import { startOfMonthInDisplayZone, startOfTodayInDisplayZone } from "@/lib/utils";
import { sortPlans } from "@/lib/display-order";
import { and, count, desc, eq, gte, inArray, isNotNull, isNull, sql, type AnyColumn } from "drizzle-orm";
import { db } from "@/lib/db";
import { customers, locations, payments, platformRevenue, plans, routers, tenants, voucherCredentials, vouchers } from "@/lib/db-schema";
import { byteOrder, dropRejectedNulls, parseRow } from "@/lib/db-rows";
import {
  DocumentSnapshot,
  QueryDocumentSnapshot,
  Timestamp,
} from "firebase-admin/firestore";
import {
  UserSchema,
  LocationSchema,
  RouterSchema,
  PlanSchema,
  VoucherSchema,
  PaymentSchema,
  TenantSchema,
  TenantCustomerSchema,
  VoucherCredentialSchema,
  User,
  Location,
  Router,
  Plan,
  Voucher,
  Payment,
  Tenant,
  TenantCustomer,
  VoucherCredential,
} from "@/types/schemas";

/** Any Timestamp in a value, however deeply nested, as a Date. */
function convertValue(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  if (value instanceof Timestamp) return value.toDate();
  if (Array.isArray(value)) return value.map(convertValue);
  const result: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) result[key] = convertValue(inner);
  return result;
}

/**
 * A document's fields with every Timestamp as a Date, ready for a schema to
 * parse. A missing document's `data()` is undefined, which comes back empty.
 */
function convertTimestamps(data: Record<string, unknown> | undefined): Record<string, unknown> {
  return data ? (convertValue(data) as Record<string, unknown>) : {};
}

/**
 * Safely parse a Firestore document as a User
 */
export function parseUser(doc: DocumentSnapshot | QueryDocumentSnapshot): User | null {
  if (!doc.exists) return null;
  
  const data = convertTimestamps(doc.data());
  return UserSchema.parse({ uid: doc.id, ...data });
}

/**
 * Safely parse a Firestore document as a Location
 */
export function parseLocation(doc: DocumentSnapshot | QueryDocumentSnapshot): Location | null {
  if (!doc.exists) return null;
  
  const data = convertTimestamps(doc.data());
  return LocationSchema.parse({ id: doc.id, ...data });
}

/**
 * Safely parse a Firestore document as a Router
 */
export function parseRouter(doc: DocumentSnapshot | QueryDocumentSnapshot): Router | null {
  if (!doc.exists) return null;
  
  const data = convertTimestamps(doc.data());
  return RouterSchema.parse({ id: doc.id, ...data });
}

/**
 * Safely parse a Firestore document as a Plan
 */
export function parsePlan(doc: DocumentSnapshot | QueryDocumentSnapshot): Plan | null {
  if (!doc.exists) return null;
  
  const data = convertTimestamps(doc.data());
  return PlanSchema.parse({ id: doc.id, ...data });
}

/**
 * Safely parse a Firestore document as a Voucher
 */
export function parseVoucher(doc: DocumentSnapshot | QueryDocumentSnapshot): Voucher | null {
  if (!doc.exists) return null;
  
  const data = convertTimestamps(doc.data());
  return VoucherSchema.parse({ id: doc.id, ...data });
}

/**
 * Safely parse a Firestore document as a Payment
 */
export function parsePayment(doc: DocumentSnapshot | QueryDocumentSnapshot): Payment | null {
  if (!doc.exists) return null;
  
  const data = convertTimestamps(doc.data());
  return PaymentSchema.parse({ id: doc.id, ...data });
}

/**
 * Batch parse multiple documents of the same type
 */
export function parseUsers(docs: (DocumentSnapshot | QueryDocumentSnapshot)[]): User[] {
  return docs.map(parseUser).filter((u): u is User => u !== null);
}

export function parseLocations(docs: (DocumentSnapshot | QueryDocumentSnapshot)[]): Location[] {
  return docs.map(parseLocation).filter((l): l is Location => l !== null);
}

export function parseRouters(docs: (DocumentSnapshot | QueryDocumentSnapshot)[]): Router[] {
  return docs.map(parseRouter).filter((r): r is Router => r !== null);
}

export function parsePlans(docs: (DocumentSnapshot | QueryDocumentSnapshot)[]): Plan[] {
  return docs.map(parsePlan).filter((p): p is Plan => p !== null);
}

export function parseVouchers(docs: (DocumentSnapshot | QueryDocumentSnapshot)[]): Voucher[] {
  return docs.map(parseVoucher).filter((v): v is Voucher => v !== null);
}

export function parsePayments(docs: (DocumentSnapshot | QueryDocumentSnapshot)[]): Payment[] {
  return docs.map(parsePayment).filter((p): p is Payment => p !== null);
}

/**
 * Safely parse a Firestore document as a Tenant
 */
export function parseTenant(doc: DocumentSnapshot | QueryDocumentSnapshot): Tenant | null {
  if (!doc.exists) return null;
  
  const data = convertTimestamps(doc.data());
  return TenantSchema.parse({ id: doc.id, ...data });
}

export function parseTenants(docs: (DocumentSnapshot | QueryDocumentSnapshot)[]): Tenant[] {
  return docs.map(parseTenant).filter((t): t is Tenant => t !== null);
}

/**
 * Safely parse a Firestore document as a TenantCustomer
 */
export function parseTenantCustomer(doc: DocumentSnapshot | QueryDocumentSnapshot): TenantCustomer | null {
  if (!doc.exists) return null;
  
  const data = convertTimestamps(doc.data());
  return TenantCustomerSchema.parse({ ...data });
}

export function parseTenantCustomers(docs: (DocumentSnapshot | QueryDocumentSnapshot)[]): TenantCustomer[] {
  return docs.map(parseTenantCustomer).filter((t): t is TenantCustomer => t !== null);
}

/**
 * Rows to the shapes the Firestore documents used to parse into. The doc
 * parsers above stay for modules not yet ported (docs/plans/supabase-migration.md).
 */
const rowTo = {
  tenant: (r: Record<string, unknown>) => parseRow(TenantSchema, "tenants", r) as Tenant,
  location: (r: Record<string, unknown>) => parseRow(LocationSchema, "locations", r) as Location,
  router: (r: Record<string, unknown>) => parseRow(RouterSchema, "routers", r) as Router,
  plan: (r: Record<string, unknown>) => parseRow(PlanSchema, "plans", r) as Plan,
  voucher: (r: Record<string, unknown>) => parseRow(VoucherSchema, "vouchers", r) as Voucher,
  payment: (r: Record<string, unknown>) => parseRow(PaymentSchema, "payments", r) as Payment,
  customer: (r: Record<string, unknown>) => parseRow(TenantCustomerSchema, "customers", r) as TenantCustomer,
};

/** A kobo sum as a number, 0 over no rows (Firestore's sum gave 0 too). */
const sumKobo = (column: AnyColumn) => sql<number>`coalesce(sum(${column}), 0)`.mapWith(Number);

/**
 * Look up a tenant by slug (server-side only)
 * Used by middleware and API routes to resolve
 * the tenant from the URL slug
 */
export async function getTenantBySlug(slug: string): Promise<Tenant | null> {
  const [row] = await db().select().from(tenants).where(eq(tenants.slug, slug)).limit(1);
  return row ? rowTo.tenant(row) : null;
}

/**
 * Look up a tenant by owner UID (server-side only)
 * Used after owner login to load their tenant context
 */
export async function getTenantByOwnerUid(ownerUid: string): Promise<Tenant | null> {
  const [row] = await db().select().from(tenants).where(eq(tenants.ownerUid, ownerUid)).limit(1);
  return row ? rowTo.tenant(row) : null;
}

/**
 * Check if a slug is already taken (server-side only)
 * Used during tenant onboarding
 */
export async function isSlugAvailable(slug: string): Promise<boolean> {
  const rows = await db().select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, slug)).limit(1);
  return rows.length === 0;
}

// Newest first, ties by id descending: the order Firestore gave a
// `createdAt desc` query, so lists do not reshuffle at the cutover.

/**
 * Fetch all active locations for a tenant
 */
export async function getTenantLocations(
  tenantId: string,
  activeOnly = false
): Promise<Location[]> {
  const rows = await db()
    .select()
    .from(locations)
    .where(and(eq(locations.tenantId, tenantId), activeOnly ? eq(locations.active, true) : undefined))
    .orderBy(desc(locations.createdAt), desc(byteOrder(locations.id)));
  return rows.map(rowTo.location);
}

/**
 * Fetch all routers for a tenant
 */
export async function getTenantRouters(
  tenantId: string,
  activeOnly = false
): Promise<Router[]> {
  const rows = await db()
    .select()
    .from(routers)
    .where(and(eq(routers.tenantId, tenantId), activeOnly ? eq(routers.active, true) : undefined))
    .orderBy(desc(routers.createdAt), desc(byteOrder(routers.id)));
  return rows.map(rowTo.router);
}

/**
 * Fetch all plans for a tenant, optionally
 * filtered by locationId
 */
/** One location, parsed; null when the tenant has no such location. */
export async function getTenantLocation(tenantId: string, locationId: string): Promise<Location | null> {
  const [row] = await db()
    .select()
    .from(locations)
    .where(and(eq(locations.tenantId, tenantId), eq(locations.id, locationId)));
  return row ? rowTo.location(row) : null;
}

/** One plan, parsed; null when the tenant has no such plan. */
export async function getTenantPlan(tenantId: string, planId: string): Promise<Plan | null> {
  const [row] = await db().select().from(plans).where(and(eq(plans.tenantId, tenantId), eq(plans.id, planId)));
  return row ? rowTo.plan(row) : null;
}

export async function getTenantPlans(
  tenantId: string,
  locationId?: string
): Promise<Plan[]> {
  const rows = await db()
    .select()
    .from(plans)
    .where(and(eq(plans.tenantId, tenantId), locationId ? eq(plans.locationId, locationId) : undefined))
    .orderBy(desc(plans.createdAt), desc(byteOrder(plans.id)));
  // What callers get is the owner's order (lib/display-order.ts); the
  // createdAt order only decides where plans not yet placed fall.
  return sortPlans(rows.map(rowTo.plan));
}

/**
 * Fetch all vouchers for a tenant
 */
export async function getTenantVouchers(
  tenantId: string,
  status?: "active" | "expired" | "failed" | "superseded",
  max?: number
): Promise<Voucher[]> {
  const query = db()
    .select()
    .from(vouchers)
    .where(and(eq(vouchers.tenantId, tenantId), status ? eq(vouchers.status, status) : undefined))
    .orderBy(desc(vouchers.createdAt), desc(byteOrder(vouchers.id)));
  // Callers that only render the first N rows should pass `max`.
  const rows = max ? await query.limit(max) : await query;
  return rows.map(rowTo.voucher);
}

/**
 * One customer's recent vouchers at one tenant, newest first.
 *
 * What the renewal decision reads (lib/voucher-renewal.ts): whether this
 * person already holds a live credential for the plan they are buying
 * again. A customer's own voucher history is small, so callers filter on
 * plan and status in memory.
 *
 * `max` is a real bound, not a nicety: this runs inside fulfilment, on the
 * path a buyer is waiting on. Twenty is far more history than any decision
 * here looks at, since only vouchers still running can be acted on.
 */
export async function getCustomerVouchers(
  tenantId: string,
  userId: string,
  max = 20
): Promise<Voucher[]> {
  const rows = await db()
    .select()
    .from(vouchers)
    .where(and(eq(vouchers.tenantId, tenantId), eq(vouchers.userId, userId)))
    .orderBy(desc(vouchers.createdAt), desc(byteOrder(vouchers.id)))
    .limit(max);
  return rows.map(rowTo.voucher);
}

/**
 * Vouchers issued at one location - the platform half of the hotspot-user
 * reconciliation (see lib/hotspot-users.ts), joined to router users by
 * username.
 *
 * Archived vouchers are left out: this is the reconciliation view only.
 * Dashboards and the voucher list deliberately still count archived rows,
 * since the sale happened.
 */
export async function getTenantVouchersByLocation(
  tenantId: string,
  locationId: string
): Promise<Voucher[]> {
  const rows = await db()
    .select()
    .from(vouchers)
    .where(
      and(eq(vouchers.tenantId, tenantId), eq(vouchers.locationId, locationId), isNull(vouchers.archivedAt))
    )
    .orderBy(byteOrder(vouchers.id));
  return rows.map(rowTo.voucher);
}

/**
 * Fetch all payments for a tenant
 */
export async function getTenantPayments(
  tenantId: string,
  max?: number
): Promise<Payment[]> {
  const query = db()
    .select()
    .from(payments)
    .where(eq(payments.tenantId, tenantId))
    .orderBy(desc(payments.createdAt), desc(byteOrder(payments.id)));
  // See getTenantVouchers: list views should ask for exactly what they show.
  const rows = max ? await query.limit(max) : await query;
  return rows.map(rowTo.payment);
}

/**
 * The payment behind a voucher, for the user detail view. Payments carry
 * voucherId once the voucher is created, so this is a single indexed
 * lookup rather than a scan.
 */
export async function getTenantPaymentForVoucher(
  tenantId: string,
  voucherId: string
): Promise<Payment | null> {
  const [row] = await db()
    .select()
    .from(payments)
    .where(and(eq(payments.tenantId, tenantId), eq(payments.voucherId, voucherId)))
    .orderBy(byteOrder(payments.id))
    .limit(1);
  return row ? rowTo.payment(row) : null;
}

/**
 * Look up a single customer record for a tenant (used to tell an existing
 * customer apart from a brand-new one for limit enforcement).
 */
export async function getTenantCustomer(
  tenantId: string,
  uid: string
): Promise<TenantCustomer | null> {
  const [row] = await db()
    .select()
    .from(customers)
    .where(and(eq(customers.tenantId, tenantId), eq(customers.uid, uid)));
  return row ? rowTo.customer(row) : null;
}

/**
 * A customer's chosen voucher username and password at one tenant, or null
 * if they never set any (which is most of them - the feature is opt-in and
 * everyone else keeps getting random codes).
 *
 * Read on the fulfilment path, so it stays a single lookup by key.
 */
export async function getVoucherCredential(
  tenantId: string,
  uid: string
): Promise<VoucherCredential | null> {
  const [row] = await db()
    .select()
    .from(voucherCredentials)
    .where(and(eq(voucherCredentials.tenantId, tenantId), eq(voucherCredentials.uid, uid)));
  if (!row) return null;

  const parsed = VoucherCredentialSchema.safeParse(
    dropRejectedNulls(VoucherCredentialSchema.shape, row)
  );
  return parsed.success ? parsed.data : null;
}

/**
 * Saves a customer's handle and password at one tenant and returns the
 * suffix their username carries. The suffix is generated once and kept for
 * ever after, since rotating it would change the username behind their back:
 * the update never touches it, so two first saves racing keep whichever
 * landed first, and both are answered with that one.
 */
export async function saveVoucherCredential(input: {
  tenantId: string;
  uid: string;
  handle: string;
  password: string;
  suffixIfNew: string;
}): Promise<string> {
  const [stored] = await db()
    .insert(voucherCredentials)
    .values({
      tenantId: input.tenantId,
      uid: input.uid,
      handle: input.handle,
      suffix: input.suffixIfNew,
      password: input.password,
    })
    .onConflictDoUpdate({
      target: [voucherCredentials.tenantId, voucherCredentials.uid],
      set: { handle: input.handle, password: input.password, updatedAt: new Date() },
    })
    .returning({ suffix: voucherCredentials.suffix });
  return stored.suffix;
}

/**
 * Customers who have paid this tenant in the last 30 days - what a plan's
 * limits.maxCustomers is measured against (lib/active-customers.ts).
 */
export async function getActiveCustomerCount(
  tenantId: string,
  now: Date = new Date()
): Promise<number> {
  const { activeCustomerWindowStart } = await import("@/lib/active-customers");

  const [row] = await db()
    .select({ n: count() })
    .from(customers)
    .where(
      and(eq(customers.tenantId, tenantId), gte(customers.lastPurchaseAt, activeCustomerWindowStart(now)))
    );
  return row.n;
}

/**
 * Get all tenants (superadmin only)
 */
export async function getAllTenants(options?: {
  status?: "active" | "suspended" | "pending";
  limit?: number;
}): Promise<Tenant[]> {
  const query = db()
    .select()
    .from(tenants)
    .where(options?.status ? eq(tenants.status, options.status) : undefined)
    .orderBy(desc(tenants.createdAt), desc(byteOrder(tenants.id)));
  const rows = options?.limit ? await query.limit(options.limit) : await query;
  return rows.map(rowTo.tenant);
}

/**
 * Get platform-wide stats (superadmin only)
 */
export async function getPlatformStats(): Promise<{
  totalTenants: number;
  activeTenants: number;
  suspendedTenants: number;
  pendingTenants: number;
  totalVouchersAllTenants: number;
  totalRevenueAllTenants: number;
  todayRevenueAllTenants: number;
  mrr: number;
}> {
  // Midnight in Lagos, not in whatever zone this process runs in. The VPS
  // is UTC, so `setHours(0,0,0,0)` made "today" run 01:00 to 01:00 for every
  // person who reads the number.
  const today = startOfTodayInDisplayZone();
  const status = (s: string) => sql<number>`count(*) filter (where ${tenants.status} = ${s})`.mapWith(Number);
  const commission = eq(platformRevenue.source, "commission");

  const [[tenantCounts], [activeVouchers], [revenue]] = await Promise.all([
    db()
      .select({
        total: count(),
        active: status("active"),
        suspended: status("suspended"),
        pending: status("pending"),
        mrr: sql<number>`coalesce(sum(${tenants.monthlyFee}) filter (where ${tenants.status} = 'active'), 0)`.mapWith(Number),
      })
      .from(tenants),
    db().select({ n: count() }).from(vouchers).where(eq(vouchers.status, "active")),
    // Commission from the revenue ledger, where every sale's share is
    // written beside its payment (docs/platform-revenue.md).
    db()
      .select({
        total: sumKobo(platformRevenue.amountKobo),
        today: sql<number>`coalesce(sum(${platformRevenue.amountKobo}) filter (where ${gte(platformRevenue.occurredAt, today)}), 0)`.mapWith(Number),
      })
      .from(platformRevenue)
      .where(commission),
  ]);

  return {
    totalTenants: tenantCounts.total,
    activeTenants: tenantCounts.active,
    suspendedTenants: tenantCounts.suspended,
    pendingTenants: tenantCounts.pending,
    totalVouchersAllTenants: activeVouchers.n,
    totalRevenueAllTenants: revenue.total,
    todayRevenueAllTenants: revenue.today,
    mrr: tenantCounts.mrr,
  };
}

/** Kobo, all time and since the 1st of this month (Lagos). */
export interface RevenueWindow {
  lifetimeKobo: number;
  monthKobo: number;
}

/**
 * What tenants have paid the platform, by what for, from the revenue ledger
 * (lib/platform-revenue.ts). Money collected, unlike `mrr`, which is what
 * active tenants' plans say they should pay. Sale commission, also on the
 * ledger, is read by getPlatformStats with its "today" figure.
 */
export async function getPlatformRevenue(): Promise<
  Record<"plan" | "addon" | "credits", RevenueWindow>
> {
  const monthStart = startOfMonthInDisplayZone();
  const sources = ["plan", "addon", "credits"] as const;
  const rows = await db()
    .select({
      source: platformRevenue.source,
      lifetimeKobo: sumKobo(platformRevenue.amountKobo),
      monthKobo: sql<number>`coalesce(sum(${platformRevenue.amountKobo}) filter (where ${gte(platformRevenue.occurredAt, monthStart)}), 0)`.mapWith(Number),
    })
    .from(platformRevenue)
    .where(inArray(platformRevenue.source, [...sources]))
    .groupBy(platformRevenue.source);

  return Object.fromEntries(
    sources.map((source) => {
      const row = rows.find((r) => r.source === source);
      return [source, { lifetimeKobo: row?.lifetimeKobo ?? 0, monthKobo: row?.monthKobo ?? 0 }];
    })
  ) as Record<(typeof sources)[number], RevenueWindow>;
}

/**
 * Per-tenant voucher-sale earnings, for the superadmin billing page.
 */
export interface TenantEarnings {
  /** Everything customers paid through this tenant's portal. */
  grossKobo: number;
  /** The platform's cut of that, as the sale was split: the ledger's commission. */
  platformShareKobo: number;
  paymentCount: number;
  /**
   * Generated codes the tenant sold for cash, at first use. Theirs alone:
   * the money never passed through the platform, so it has no share.
   */
  cashSalesKobo: number;
  cashSaleCount: number;
  /** What this tenant has paid the platform: plans, addons, credits. */
  paidToPlatformKobo: number;
}

/**
 * Each tenant's sales, cash sales and payments to the platform, one row per
 * tenant. Three grouped queries, whatever the number of tenants.
 */
export async function getTenantEarnings(
  tenantIds: string[]
): Promise<Record<string, TenantEarnings>> {
  if (tenantIds.length === 0) return {};

  const [sales, cash, revenue] = await Promise.all([
    // Gross and count are the tenant's own sales, so they stay on payments.
    db()
      .select({ tenantId: payments.tenantId, n: count(), gross: sumKobo(payments.amount) })
      .from(payments)
      .where(and(inArray(payments.tenantId, tenantIds), eq(payments.status, "success")))
      .groupBy(payments.tenantId),
    // Generated codes sold for cash carry cashSaleKobo; nothing else does.
    db()
      .select({ tenantId: vouchers.tenantId, n: count(), total: sumKobo(vouchers.cashSaleKobo) })
      .from(vouchers)
      .where(and(inArray(vouchers.tenantId, tenantIds), isNotNull(vouchers.cashSaleKobo)))
      .groupBy(vouchers.tenantId),
    // What the platform took, from the ledger: commission, and everything
    // paid for directly.
    db()
      .select({
        tenantId: platformRevenue.tenantId,
        commission: sql<number>`coalesce(sum(${platformRevenue.amountKobo}) filter (where ${platformRevenue.source} = 'commission'), 0)`.mapWith(Number),
        paid: sql<number>`coalesce(sum(${platformRevenue.amountKobo}) filter (where ${platformRevenue.source} in ('plan', 'addon', 'credits')), 0)`.mapWith(Number),
      })
      .from(platformRevenue)
      .where(inArray(platformRevenue.tenantId, tenantIds))
      .groupBy(platformRevenue.tenantId),
  ]);

  const byTenant = <T extends { tenantId: string | null }>(rows: T[]) =>
    new Map(rows.map((r) => [r.tenantId, r]));
  const s = byTenant(sales);
  const c = byTenant(cash);
  const r = byTenant(revenue);

  return Object.fromEntries(
    tenantIds.map((id) => [
      id,
      {
        grossKobo: s.get(id)?.gross ?? 0,
        platformShareKobo: r.get(id)?.commission ?? 0,
        paymentCount: s.get(id)?.n ?? 0,
        cashSalesKobo: c.get(id)?.total ?? 0,
        cashSaleCount: c.get(id)?.n ?? 0,
        paidToPlatformKobo: r.get(id)?.paid ?? 0,
      },
    ])
  );
}
