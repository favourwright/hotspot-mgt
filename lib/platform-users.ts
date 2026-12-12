/**
 * Every account on the platform, for /superadmin/users.
 *
 * Read-only by design. Changing a role is how the superadmin demotion
 * incident happened (docs/auth-and-security.md), so nothing here writes;
 * any action on an account gets its own design.
 *
 * Paged the way `lib/transactions.ts` is: a `<millis>_<uid>` cursor over
 * `created_at desc, uid desc`, `limit + 1` for "is there more", and totals
 * from aggregates over the same filter rather than from the rows on screen.
 *
 * Three tables make an account, joined here and nowhere else:
 *
 * - `users`, the profile: role, tenant, `last_seen_at`.
 * - `auth_user`, the login: name, whether the email is verified. Deliberately
 *   not a foreign key of `users` (lib/db-schema.ts), so either can exist
 *   without the other, and the page reports both cases.
 * - `tenants`, for an owner's business.
 *
 * Nothing here selects a password, token, IP or user agent.
 */

import { and, count, desc, eq, gte, inArray, isNotNull, isNull, lt, max, min, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/lib/db";
import { authAccount, authSession, authUser, locations, payments, routers, tenants, users } from "@/lib/db-schema";
import { byteOrder } from "@/lib/db-rows";
import { normalizeRole, type UserRole } from "@/lib/auth-claims";
import { addDays } from "@/lib/stats-period";
import { DISPLAY_TIME_ZONE, displayZoneDateKey, startOfDisplayZoneDate } from "@/lib/utils";

export const USERS_PAGE_SIZE = 25;

/** Legacy "admin" is an owner on read (docs/data-model.md). */
const OWNER_ROLES = ["owner", "admin"];

export const USER_ROLE_FILTERS = ["owner", "customer", "superadmin"] as const;
export type UserRoleFilter = (typeof USER_ROLE_FILTERS)[number];

/**
 * Named slices of the list. One axis rather than several dropdowns, because
 * each is a question someone actually asks ("who never confirmed their
 * email?", "which businesses stopped before their first sale?").
 *
 * The three `no-*` stages are exclusive: each is the step an owner's
 * business is stuck at, so together they partition the unfinished ones.
 */
export const USER_SEGMENTS = [
  "active",
  "dormant",
  "never-seen",
  "unverified",
  "no-router",
  "no-location",
  "no-sale",
  "missing-login",
  "owner-no-tenant",
] as const;
export type UserSegment = (typeof USER_SEGMENTS)[number];

const ACTIVE_DAYS = 7;
const DORMANT_DAYS = 30;

export interface UserFilters {
  role: UserRoleFilter | null;
  segment: UserSegment | null;
  /** Accounts made at this business (users.signup_tenant_id). */
  joinedVia?: string | null;
  /** The start of an email address, or a whole uid. */
  search: string | null;
}

export interface PlatformUserRow {
  uid: string;
  email: string;
  /** From the login; empty when the account never gave one. */
  name: string;
  role: UserRole;
  tenantId: string | null;
  tenantSlug: string | null;
  tenantName: string | null;
  /** The business the account was made at, when that was recorded. */
  joinedViaName: string | null;
  /** Null when there is no login behind the profile. */
  emailVerified: boolean | null;
  hasLogin: boolean;
  createdAt: Date;
  lastSeenAt: Date | null;
}

/* --------------------------------------------------- the sort and cursor */

/**
 * How the list is ordered. Every order ends on the uid, in byte order, so
 * ties never repeat or skip a row across pages.
 *
 * The two "seen" orders put accounts with no visit on record last, whichever
 * way the rest run: an empty value is not the oldest visit.
 */
export const USER_SORTS = ["newest", "oldest", "last-seen", "least-seen"] as const;
export type UserSort = (typeof USER_SORTS)[number];

/**
 * A time as the cursor holds it. Postgres keeps microseconds and a JS Date
 * only milliseconds, so ordering by the raw column would let a cursor land
 * between two rows of the same millisecond and skip one. Ordering and
 * comparing at the cursor's own precision cannot.
 */
const ms = (column: typeof users.createdAt | typeof users.lastSeenAt) => sql`date_trunc('milliseconds', ${column})`;
const uidC = sql`${users.uid} collate "C"`;

function orderFor(sort: UserSort): SQL[] {
  switch (sort) {
    case "newest":
      return [sql`${ms(users.createdAt)} desc`, sql`${uidC} desc`];
    case "oldest":
      return [sql`${ms(users.createdAt)} asc`, sql`${uidC} asc`];
    case "last-seen":
      return [sql`${ms(users.lastSeenAt)} desc nulls last`, sql`${uidC} desc`];
    case "least-seen":
      return [sql`${ms(users.lastSeenAt)} asc nulls last`, sql`${uidC} asc`];
  }
}

/** Rows after the cursor in `orderFor(sort)`. */
function after(sort: UserSort, cursor: { at: Date | null; uid: string }): SQL {
  const id = sql`${cursor.uid} collate "C"`;
  if (sort === "last-seen" || sort === "least-seen") {
    const beyond = sort === "last-seen" ? sql`<` : sql`>`;
    // Past the last dated row, the undated ones follow, by uid alone.
    if (!cursor.at) return sql`(${users.lastSeenAt} is null and ${uidC} ${beyond} ${id})`;
    const at = sql`${cursor.at.toISOString()}::timestamptz`;
    return sql`((${ms(users.lastSeenAt)}, ${uidC}) ${beyond} (${at}, ${id}) or ${users.lastSeenAt} is null)`;
  }
  const at = sql`${(cursor.at ?? new Date(0)).toISOString()}::timestamptz`;
  return sort === "oldest"
    ? sql`(${ms(users.createdAt)}, ${uidC}) > (${at}, ${id})`
    : sql`(${ms(users.createdAt)}, ${uidC}) < (${at}, ${id})`;
}

/** `<millis>_<uid>`, or `n_<uid>` past the last dated row of a "seen" order. */
function encodeCursor(row: PlatformUserRow, sort: UserSort): string {
  const at = sort === "last-seen" || sort === "least-seen" ? row.lastSeenAt : row.createdAt;
  return `${at ? at.getTime() : "n"}_${row.uid}`;
}

/** Split on the FIRST underscore: a uid may contain one (docs/architecture.md, "two traps"). */
export function decodeCursor(cursor: string): { at: Date | null; uid: string } | null {
  const separator = cursor.indexOf("_");
  if (separator <= 0) return null;
  const head = cursor.slice(0, separator);
  const uid = cursor.slice(separator + 1);
  if (!uid) return null;
  if (head === "n") return { at: null, uid };
  const millis = Number(head);
  return Number.isFinite(millis) ? { at: new Date(millis), uid } : null;
}

/* ------------------------------------------------------------ the filters */

const daysAgo = (days: number) => sql`now() - make_interval(days => ${days})`;

const hasRouter = sql`exists (select 1 from ${routers} where ${routers.tenantId} = ${tenants.id})`;
const hasLocation = sql`exists (select 1 from ${locations} where ${locations.tenantId} = ${tenants.id})`;
const hasSale = sql`exists (select 1 from ${payments} where ${payments.tenantId} = ${tenants.id} and ${payments.status} = 'success')`;

const isOwner = inArray(users.role, OWNER_ROLES);

/**
 * Where a business is in setup, as one stage each: the furthest it has got,
 * so the stages add up to every business and a business that somehow sold
 * before adding a location counts as selling, not as stuck. The segments of
 * the same names use these, so "show" lists exactly the count beside it.
 */
const stageNoSale = sql`(${hasLocation} and not ${hasSale})`;
const stageNoLocation = sql`(${hasRouter} and not ${hasLocation} and not ${hasSale})`;
const stageNoRouter = sql`(not ${hasRouter} and not ${hasLocation} and not ${hasSale})`;

/** The signup business, joined under its own name beside the owner's `tenants`. */
const signupTenant = alias(tenants, "signup_tenant");

function segmentWhere(segment: UserSegment): SQL | undefined {
  switch (segment) {
    case "active":
      return gte(users.lastSeenAt, daysAgo(ACTIVE_DAYS));
    case "dormant":
      return lt(users.lastSeenAt, daysAgo(DORMANT_DAYS));
    case "never-seen":
      return isNull(users.lastSeenAt);
    case "unverified":
      return eq(authUser.emailVerified, false);
    case "no-router":
      return and(isOwner, isNotNull(tenants.id), stageNoRouter);
    case "no-location":
      return and(isOwner, stageNoLocation);
    case "no-sale":
      return and(isOwner, stageNoSale);
    case "missing-login":
      return isNull(authUser.id);
    case "owner-no-tenant":
      return and(isOwner, isNull(tenants.id));
  }
}

/** `%`, `_` and `\` typed into the box are letters, not patterns. */
function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function applyFilters(filters: UserFilters, extra?: SQL): SQL | undefined {
  const term = filters.search?.trim();
  return and(
    filters.role === "owner" ? isOwner : filters.role ? eq(users.role, filters.role) : undefined,
    filters.segment ? segmentWhere(filters.segment) : undefined,
    filters.joinedVia ? eq(users.signupTenantId, filters.joinedVia) : undefined,
    term
      ? or(
          // Matches users_email_prefix_idx exactly: lower(email) text_pattern_ops.
          sql`lower(${users.email}) like ${`${escapeLike(term.toLowerCase())}%`}`,
          eq(users.uid, term),
        )
      : undefined,
    extra,
  );
}

const rowColumns = {
  uid: users.uid,
  email: users.email,
  name: authUser.name,
  role: users.role,
  tenantId: users.tenantId,
  tenantSlug: tenants.slug,
  tenantName: tenants.businessName,
  joinedViaName: signupTenant.businessName,
  emailVerified: authUser.emailVerified,
  loginId: authUser.id,
  createdAt: users.createdAt,
  lastSeenAt: users.lastSeenAt,
};

function baseQuery<T extends Record<string, unknown>>(columns: T) {
  return db()
    .select(columns as never)
    .from(users)
    .leftJoin(authUser, eq(authUser.id, users.uid))
    .leftJoin(tenants, eq(tenants.id, users.tenantId))
    .leftJoin(signupTenant, eq(signupTenant.id, users.signupTenantId));
}

type RawRow = {
  uid: string;
  email: string;
  name: string | null;
  role: string;
  tenantId: string | null;
  tenantSlug: string | null;
  tenantName: string | null;
  joinedViaName: string | null;
  emailVerified: boolean | null;
  loginId: string | null;
  createdAt: Date;
  lastSeenAt: Date | null;
};

function toRow(r: RawRow): PlatformUserRow {
  return {
    uid: r.uid,
    email: r.email,
    name: r.name ?? "",
    role: normalizeRole(r.role) ?? "customer",
    tenantId: r.tenantId,
    tenantSlug: r.tenantSlug,
    tenantName: r.tenantName,
    joinedViaName: r.joinedViaName,
    emailVerified: r.loginId ? Boolean(r.emailVerified) : null,
    hasLogin: Boolean(r.loginId),
    createdAt: r.createdAt,
    lastSeenAt: r.lastSeenAt,
  };
}

/* ------------------------------------------------------------- the list */

export interface UserPage {
  users: PlatformUserRow[];
  /** Null on the last page. */
  nextCursor: string | null;
}

export async function queryUsers(params: {
  filters: UserFilters;
  sort?: UserSort;
  cursor?: string | null;
  pageSize?: number;
}): Promise<UserPage> {
  const pageSize = params.pageSize ?? USERS_PAGE_SIZE;
  const sort = params.sort ?? "newest";
  const decoded = params.cursor ? decodeCursor(params.cursor) : null;

  const rows = (await baseQuery(rowColumns)
    .where(applyFilters(params.filters, decoded ? after(sort, decoded) : undefined))
    .orderBy(...orderFor(sort))
    .limit(pageSize + 1)) as unknown as RawRow[];

  const page = rows.slice(0, pageSize).map(toRow);
  return {
    users: page,
    nextCursor: rows.length > pageSize && page.length > 0 ? encodeCursor(page[page.length - 1], sort) : null,
  };
}

/** Accounts matching the filter, counted over the same joins and `where`. */
export async function countUsers(filters: UserFilters): Promise<number> {
  const [row] = (await baseQuery({ n: count() }).where(applyFilters(filters))) as unknown as Array<{ n: number }>;
  return row.n;
}

/* ---------------------------------------------------------- the overview */

export interface UsersSummary {
  total: number;
  owners: number;
  customers: number;
  superadmins: number;
  new7: number;
  new30: number;
  /** The 30 days before the last 30, for the change on the card. */
  previous30: number;
  active7: number;
  unverified: number;
  /** A profile with no login: that account cannot sign in. */
  missingLogin: number;
  ownerNoTenant: number;
  /** A login with no profile. Made into a customer on its next sign-in (lib/session.ts). */
  loginsWithoutProfile: number;
}

/** Every business, by its setup stage (see `stageNoRouter`); the four add up to `tenants`. */
export interface ActivationFunnel {
  tenants: number;
  noRouter: number;
  noLocation: number;
  noSale: number;
  selling: number;
}

export interface SignupDay {
  dateKey: string;
  owners: number;
  customers: number;
}

export interface UsersOverview {
  summary: UsersSummary;
  funnel: ActivationFunnel;
  /** The last 90 days in Lagos terms, oldest first, today last. */
  signups: SignupDay[];
  /**
   * The accounts behind each health count, newest first, up to
   * HEALTH_SAMPLE each; the count says how many there are in all. Logins
   * without a profile are listed here because the list cannot show them: it
   * reads `users`.
   */
  health: {
    missingLogin: HealthAccount[];
    ownerNoTenant: HealthAccount[];
    loginsWithoutProfile: HealthAccount[];
  };
}

export interface HealthAccount {
  uid: string;
  email: string;
  createdAt: Date;
}

export const SIGNUP_DAYS = 90;
export const HEALTH_SAMPLE = 10;

const toHealth = (r: PlatformUserRow): HealthAccount => ({ uid: r.uid, email: r.email, createdAt: r.createdAt });
const sampleOf = (segment: UserSegment) =>
  queryUsers({ filters: { role: null, segment, search: null }, pageSize: HEALTH_SAMPLE }).then((p) => p.users.map(toHealth));

const n = (expr: SQL) => sql<number>`${expr}`.mapWith(Number);

export async function getUsersOverview(): Promise<UsersOverview> {
  const todayKey = displayZoneDateKey();
  const firstKey = addDays(todayKey, -(SIGNUP_DAYS - 1));
  const since = startOfDisplayZoneDate(firstKey)!;
  // The zone inlined, and grouped by position: as two bound parameters the
  // select and the group by are different expressions to Postgres.
  const day = sql<string>`to_char(${users.createdAt} at time zone '${sql.raw(DISPLAY_TIME_ZONE)}', 'YYYY-MM-DD')`;
  const ownerRoles = sql`${users.role} in ('owner', 'admin')`;

  const [[summary], [orphanCount], orphanLogins, [funnel], days, missingLogin, ownerNoTenant] = await Promise.all([
    db()
      .select({
        total: count(),
        owners: n(sql`count(*) filter (where ${ownerRoles})`),
        customers: n(sql`count(*) filter (where ${users.role} = 'customer')`),
        superadmins: n(sql`count(*) filter (where ${users.role} = 'superadmin')`),
        new7: n(sql`count(*) filter (where ${users.createdAt} >= ${daysAgo(7)})`),
        new30: n(sql`count(*) filter (where ${users.createdAt} >= ${daysAgo(30)})`),
        previous30: n(
          sql`count(*) filter (where ${users.createdAt} >= ${daysAgo(60)} and ${users.createdAt} < ${daysAgo(30)})`,
        ),
        active7: n(sql`count(*) filter (where ${users.lastSeenAt} >= ${daysAgo(ACTIVE_DAYS)})`),
        unverified: n(sql`count(*) filter (where ${authUser.id} is not null and not ${authUser.emailVerified})`),
        missingLogin: n(sql`count(*) filter (where ${authUser.id} is null)`),
        ownerNoTenant: n(sql`count(*) filter (where ${ownerRoles} and ${tenants.id} is null)`),
      })
      .from(users)
      .leftJoin(authUser, eq(authUser.id, users.uid))
      .leftJoin(tenants, eq(tenants.id, users.tenantId)),
    db()
      .select({ n: count() })
      .from(authUser)
      .leftJoin(users, eq(users.uid, authUser.id))
      .where(isNull(users.uid)),
    db()
      .select({ uid: authUser.id, email: authUser.email, createdAt: authUser.createdAt })
      .from(authUser)
      .leftJoin(users, eq(users.uid, authUser.id))
      .where(isNull(users.uid))
      .orderBy(desc(authUser.createdAt))
      .limit(HEALTH_SAMPLE),
    db()
      .select({
        tenants: count(),
        noRouter: n(sql`count(*) filter (where ${stageNoRouter})`),
        noLocation: n(sql`count(*) filter (where ${stageNoLocation})`),
        noSale: n(sql`count(*) filter (where ${stageNoSale})`),
        selling: n(sql`count(*) filter (where ${hasSale})`),
      })
      .from(tenants),
    db()
      .select({
        dateKey: day,
        owners: n(sql`count(*) filter (where ${ownerRoles})`),
        customers: n(sql`count(*) filter (where not (${ownerRoles}))`),
      })
      .from(users)
      .where(gte(users.createdAt, since))
      .groupBy(sql`1`),
    sampleOf("missing-login"),
    sampleOf("owner-no-tenant"),
  ]);

  const byDay = new Map(days.map((d) => [d.dateKey, d]));
  const signups: SignupDay[] = Array.from({ length: SIGNUP_DAYS }, (_, i) => {
    const dateKey = addDays(firstKey, i);
    const d = byDay.get(dateKey);
    return { dateKey, owners: d?.owners ?? 0, customers: d?.customers ?? 0 };
  });

  return {
    summary: { ...summary, loginsWithoutProfile: orphanCount.n },
    funnel,
    signups,
    health: { missingLogin, ownerNoTenant, loginsWithoutProfile: orphanLogins },
  };
}

/* ------------------------------------------------------------ one account */

export interface PlatformUserDetail {
  uid: string;
  email: string;
  name: string;
  /** Null when there is a login and no profile. */
  role: UserRole | null;
  emailVerified: boolean | null;
  hasProfile: boolean;
  hasLogin: boolean;
  createdAt: Date;
  lastSeenAt: Date | null;
  /** "credential" (email and password), "google", ... from auth_account. */
  signInMethods: string[];
  activeSessions: number;
  lastSignInAt: Date | null;
  /** Recorded at signup; null for accounts made before it was. */
  joinedVia: {
    channel: string;
    businessName: string | null;
    locationName: string | null;
  } | null;
  /** Derived, never stored: the business of their earliest successful payment. */
  firstPurchase: { businessName: string | null; at: Date } | null;
  tenant: {
    id: string;
    slug: string;
    businessName: string;
    status: string;
    planName: string;
    createdAt: Date;
    routers: number;
    locations: number;
    sales: number;
    salesKobo: number;
    lastSaleAt: Date | null;
  } | null;
  purchases: {
    count: number;
    spentKobo: number;
    byTenant: Array<{
      tenantId: string;
      slug: string | null;
      businessName: string | null;
      count: number;
      spentKobo: number;
      firstAt: Date;
      lastAt: Date;
    }>;
    recent: Array<{
      id: string;
      createdAt: Date;
      businessName: string | null;
      planName: string;
      amount: number;
      status: string;
      reference: string;
    }>;
  };
}

/** Everything the detail page shows, or null when no profile or login has this uid. */
export async function getPlatformUser(uid: string): Promise<PlatformUserDetail | null> {
  const [[profile], [login], accounts, [sessions], byTenant, recent] = await Promise.all([
    db()
      .select({
        email: users.email,
        role: users.role,
        tenantId: users.tenantId,
        createdAt: users.createdAt,
        lastSeenAt: users.lastSeenAt,
        signupChannel: users.signupChannel,
        signupBusiness: signupTenant.businessName,
        signupLocation: locations.name,
      })
      .from(users)
      .leftJoin(signupTenant, eq(signupTenant.id, users.signupTenantId))
      .leftJoin(locations, eq(locations.id, users.signupLocationId))
      .where(eq(users.uid, uid)),
    db()
      .select({
        email: authUser.email,
        name: authUser.name,
        emailVerified: authUser.emailVerified,
        createdAt: authUser.createdAt,
      })
      .from(authUser)
      .where(eq(authUser.id, uid)),
    db().select({ providerId: authAccount.providerId }).from(authAccount).where(eq(authAccount.userId, uid)),
    db()
      .select({
        active: n(sql`count(*) filter (where ${authSession.expiresAt} > now())`),
        lastSignInAt: max(authSession.createdAt),
      })
      .from(authSession)
      .where(eq(authSession.userId, uid)),
    db()
      .select({
        tenantId: payments.tenantId,
        slug: tenants.slug,
        businessName: tenants.businessName,
        count: count(),
        spentKobo: n(sql`coalesce(sum(${payments.amount}), 0)`),
        firstAt: min(payments.createdAt),
        lastAt: max(payments.createdAt),
      })
      .from(payments)
      .leftJoin(tenants, eq(tenants.id, payments.tenantId))
      .where(and(eq(payments.userId, uid), eq(payments.status, "success")))
      .groupBy(payments.tenantId, tenants.slug, tenants.businessName)
      .orderBy(desc(max(payments.createdAt))),
    db()
      .select({
        id: payments.id,
        createdAt: payments.createdAt,
        businessName: tenants.businessName,
        planName: payments.planName,
        amount: payments.amount,
        status: payments.status,
        reference: payments.reference,
      })
      .from(payments)
      .leftJoin(tenants, eq(tenants.id, payments.tenantId))
      .where(eq(payments.userId, uid))
      .orderBy(desc(payments.createdAt), desc(byteOrder(payments.id)))
      .limit(10),
  ]);

  if (!profile && !login) return null;

  const tenant = profile?.tenantId ? await getTenantSummary(profile.tenantId) : null;
  const earliest = byTenant.reduce<(typeof byTenant)[number] | null>(
    (first, t) => (!first || (t.firstAt && first.firstAt && t.firstAt < first.firstAt) ? t : first),
    null,
  );

  return {
    uid,
    email: profile?.email ?? login!.email,
    name: login?.name ?? "",
    role: profile ? (normalizeRole(profile.role) ?? "customer") : null,
    emailVerified: login ? login.emailVerified : null,
    hasProfile: Boolean(profile),
    hasLogin: Boolean(login),
    createdAt: profile?.createdAt ?? login!.createdAt,
    lastSeenAt: profile?.lastSeenAt ?? null,
    signInMethods: [...new Set(accounts.map((a) => a.providerId))],
    activeSessions: sessions?.active ?? 0,
    lastSignInAt: sessions?.lastSignInAt ?? null,
    joinedVia: profile?.signupChannel
      ? {
          channel: profile.signupChannel,
          businessName: profile.signupBusiness,
          locationName: profile.signupLocation,
        }
      : null,
    firstPurchase: earliest?.firstAt ? { businessName: earliest.businessName, at: earliest.firstAt } : null,
    tenant,
    purchases: {
      count: byTenant.reduce((s, t) => s + t.count, 0),
      spentKobo: byTenant.reduce((s, t) => s + t.spentKobo, 0),
      byTenant: byTenant.map((t) => ({ ...t, firstAt: t.firstAt!, lastAt: t.lastAt! })),
      recent,
    },
  };
}

async function getTenantSummary(tenantId: string): Promise<PlatformUserDetail["tenant"]> {
  const [[t], [routerCount], [locationCount], [sales]] = await Promise.all([
    db()
      .select({
        id: tenants.id,
        slug: tenants.slug,
        businessName: tenants.businessName,
        status: tenants.status,
        planName: tenants.planName,
        createdAt: tenants.createdAt,
      })
      .from(tenants)
      .where(eq(tenants.id, tenantId)),
    db().select({ n: count() }).from(routers).where(eq(routers.tenantId, tenantId)),
    db().select({ n: count() }).from(locations).where(eq(locations.tenantId, tenantId)),
    db()
      .select({
        n: count(),
        total: n(sql`coalesce(sum(${payments.amount}), 0)`),
        last: max(payments.createdAt),
      })
      .from(payments)
      .where(and(eq(payments.tenantId, tenantId), eq(payments.status, "success"))),
  ]);
  if (!t) return null;
  return {
    ...t,
    routers: routerCount.n,
    locations: locationCount.n,
    sales: sales.n,
    salesKobo: sales.total,
    lastSaleAt: sales.last,
  };
}

/* ------------------------------------------------- the "joined via" picker */

export interface JoinedViaOption {
  id: string;
  name: string;
  slug: string;
  /** Accounts recorded as made at this business. */
  signups: number;
}

export const JOINED_VIA_RESULTS = 20;

/**
 * Businesses for the "joined via" picker, searched on the server so the page
 * never loads them all.
 *
 * With no term: the businesses with the most recorded signups, the ones
 * picked most. With one: a name containing it anywhere ("wifi" finds "Gex
 * WiFi"), or a slug starting with it. A contains match cannot use an index,
 * which is fine for `tenants`: it grows by businesses, not by customers.
 */
export async function searchJoinedVia(term: string | null): Promise<JoinedViaOption[]> {
  const signups = sql<number>`(select count(*) from ${users} where ${users.signupTenantId} = ${tenants.id})`.mapWith(Number);
  const q = term?.trim().toLowerCase();
  const base = db()
    .select({ id: tenants.id, name: tenants.businessName, slug: tenants.slug, signups })
    .from(tenants);

  if (!q) {
    return base.orderBy(desc(signups), tenants.businessName).limit(10);
  }
  const like = escapeLike(q);
  return base
    .where(or(sql`lower(${tenants.businessName}) like ${`%${like}%`}`, sql`lower(${tenants.slug}) like ${`${like}%`}`))
    .orderBy(tenants.businessName)
    .limit(JOINED_VIA_RESULTS);
}

/** One business by id, for a `?via=` that arrived in a link. */
export async function getJoinedViaOption(id: string): Promise<JoinedViaOption | null> {
  const signups = sql<number>`(select count(*) from ${users} where ${users.signupTenantId} = ${tenants.id})`.mapWith(Number);
  const [row] = await db()
    .select({ id: tenants.id, name: tenants.businessName, slug: tenants.slug, signups })
    .from(tenants)
    .where(eq(tenants.id, id));
  return row ?? null;
}
