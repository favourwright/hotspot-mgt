/**
 * The Postgres schema that replaces Firestore. docs/plans/supabase-migration.md.
 *
 * Rules every table follows:
 *
 * - **Everything is in the `app` schema**, which Supabase's Data API does not
 *   expose. Nothing is ever created in `public`.
 * - **Every Firestore document id is kept** as the row's `text` primary key.
 *   Payment ids, coupon codes, deterministic webhook event ids and slugs are
 *   referenced from emails, Knomad Pay metadata and other rows.
 * - **A tenant subcollection is a table with `tenant_id`**, referencing
 *   `tenants` with no cascade: a tenant cannot be deleted from under its
 *   sales. Firestore's path did the isolation; here every tenant query must
 *   filter on `tenant_id`, and the data layer takes it as a required argument.
 *   A subcollection keyed by something meaningful (a uid, an addon key, a
 *   month) gets a composite primary key with `tenant_id`.
 * - **Columns for anything queried, ordered, summed or constrained. `jsonb`
 *   for nested objects nothing queries**, typed with the shape the code
 *   already uses where that shape is stable.
 * - Kobo is `bigint` read as a JS number. Times are `timestamptz` read as
 *   `Date`. Column names are snake_case, from the camelCase keys here
 *   (`casing: "snake_case"` in lib/db.ts and drizzle.config.ts).
 *
 * Firestore collections with no table, on purpose:
 * - `tenantSlugs`, `tenantOwners`: marker documents that made signup unique.
 *   Replaced by UNIQUE on `tenants.slug` and `tenants.owner_uid`.
 * - `capacityLocks`: empty documents that serialised creates. Replaced by
 *   locking the tenant row (`SELECT ... FOR UPDATE`).
 * - The legacy flat `locations`, `plans`, `vouchers`, `payments`: no longer
 *   exist in production.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const app = pgSchema("app");

const ts = () => timestamp({ withTimezone: true, mode: "date" });
const kobo = () => bigint({ mode: "number" });
const createdAt = () => ts().notNull().defaultNow();
const tenantRef = () =>
  text()
    .notNull()
    .references(() => tenants.id);

/* ------------------------------------------------------------ accounts */

export const users = app.table(
  "users",
  {
    uid: text().primaryKey(),
    email: text().notNull(),
    /** "superadmin" | "owner" | "customer". Legacy "admin" is normalised to "owner" by the copy. */
    role: text().notNull(),
    tenantId: text().references(() => tenants.id),
    createdAt: createdAt(),
    updatedAt: ts(),
    /**
     * The last request this account made, to the hour: lib/session.ts
     * writes it at most once an hour per account. Not taken from
     * auth_session, which loses its row on sign-out and expiry. Null for an
     * account not seen since the column was added (0022 seeded it from
     * surviving sessions and each account's latest payment).
     */
    lastSeenAt: ts(),
    /**
     * Where the account was made, recorded once by /api/auth/signup and
     * never changed (lib/signup-origin.ts). Attribution only: a customer is
     * still the platform's, not this business's, and nothing that bills or
     * counts customers reads these. Null for accounts made before they
     * existed; those are never filled by guesswork.
     */
    signupTenantId: text().references(() => tenants.id, { onDelete: "set null" }),
    /** The venue, when the signup came through its captive portal. */
    signupLocationId: text().references(() => locations.id, { onDelete: "set null" }),
    /** "portal" | "storefront" | "platform". */
    signupChannel: text(),
  },
  (t) => [
    index().on(t.email),
    index().on(t.tenantId),
    index().on(t.signupTenantId),
    // Prefix search on /superadmin/users. A plain index on `email` cannot
    // serve `like 'abc%'` under a non-C collation; text_pattern_ops can.
    index("users_email_prefix_idx").on(sql`lower(${t.email}) text_pattern_ops`),
    index().on(t.lastSeenAt),
  ],
);

/* -------------------------------------------------------- Better Auth */
// The login itself (lib/auth.ts). Property names are what Better Auth expects.
// `users` above stays the profile (role, tenant) and is independent of these:
// no foreign key, so a profile copied from Firestore never depends on its
// login having been imported. auth_user.id is the account's uid, kept from
// Firebase for every imported account.

const updatedAt = () => ts().notNull().defaultNow().$onUpdate(() => new Date());

export const authUser = app.table("auth_user", {
  id: text().primaryKey(),
  name: text().notNull().default(""),
  email: text().notNull().unique(),
  emailVerified: boolean().notNull().default(false),
  image: text(),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const authSession = app.table(
  "auth_session",
  {
    id: text().primaryKey(),
    expiresAt: ts().notNull(),
    token: text().notNull().unique(),
    ipAddress: text(),
    userAgent: text(),
    userId: text()
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index().on(t.userId)],
);

export const authAccount = app.table(
  "auth_account",
  {
    id: text().primaryKey(),
    accountId: text().notNull(),
    providerId: text().notNull(),
    userId: text()
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    accessToken: text(),
    refreshToken: text(),
    idToken: text(),
    accessTokenExpiresAt: ts(),
    refreshTokenExpiresAt: ts(),
    scope: text(),
    /** Better Auth's own hash, or `firebase$...` until that account next signs in (lib/firebase-scrypt.ts). */
    password: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index().on(t.userId)],
);

export const authVerification = app.table(
  "auth_verification",
  {
    id: text().primaryKey(),
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: ts().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index().on(t.identifier)],
);

export const tenants = app.table(
  "tenants",
  {
    id: text().primaryKey(),
    slug: text().notNull(),
    businessName: text().notNull(),
    ownerUid: text().notNull(),
    ownerEmail: text().notNull(),
    status: text().notNull(),
    planId: text().notNull(),
    planName: text().notNull().default(""),
    platformFeePercent: doublePrecision().notNull(),
    monthlyFee: kobo().notNull(),
    nextBillingDate: ts(),
    /** Parsed by `parseScheduledPlanChange` (lib/plan-change.ts), stored as written. */
    scheduledPlanChange: jsonb(),
    /** Parsed by `parseOverflowTerms` (lib/overflow.ts), stored as written. */
    overflow: jsonb(),
    planFeeLockNotifiedAt: ts(),
    /** The paid-through time (ms) each plan-period email was last sent for (lib/cron-jobs.ts). */
    planPeriodEndingNotifiedFor: bigint({ mode: "number" }),
    planPeriodDueNotifiedFor: bigint({ mode: "number" }),
    customerLimitNotice: jsonb(),
    paymentGateway: text(),
    knomadPayeeReference: text(),
    bankName: text(),
    bankCode: text(),
    accountNumber: text(),
    accountName: text(),
    wireguardPublicKey: text(),
    wireguardTunnelIp: text(),
    emailOptOuts: text().array().notNull().default(sql`'{}'::text[]`),
    portalMacNotice: boolean().notNull().default(true),
    portalAutoLogin: boolean().notNull().default(true),
    supportPhone: text(),
    supportPhoneIsWhatsapp: boolean().notNull().default(false),
    renewalExpiryMode: text().notNull().default("extend"),
    renewalDataMode: text().notNull().default("carry"),
    generatedCodeFormat: jsonb()
      .notNull()
      .default({ length: 8, charset: "alnum", prefix: "", passwordMode: "same" }),
    branding: jsonb().notNull().default({ logo: null, accentColor: null, version: 0 }),
    createdAt: createdAt(),
    updatedAt: ts().notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex().on(t.slug),
    uniqueIndex().on(t.ownerUid),
    index().on(t.status, t.createdAt),
    index().on(t.paymentGateway),
  ],
);

/* -------------------------------------------------- a tenant's network */

export const routers = app.table(
  "routers",
  {
    id: text().primaryKey(),
    tenantId: tenantRef(),
    name: text().notNull(),
    connectionMethod: text().notNull(),
    routerIp: text().notNull(),
    /** Read only through lib/router-credentials.ts, never the read model. */
    routerUser: text(),
    routerPass: text(),
    routerPassCiphertext: text(),
    routerPassKeyVersion: integer(),
    wireguardPublicKey: text(),
    wireguardTunnelIp: text(),
    wireguardInterfaceName: text(),
    wireguardListenPort: integer(),
    status: text().notNull(),
    active: boolean().notNull().default(true),
    /** The router's UTC offset at router-health's last read (lib/router-clock.ts). */
    clockOffsetMinutes: integer(),
    /** Router time minus ours at that read, in seconds. */
    clockSkewSeconds: integer(),
    clockCheckedAt: ts(),
    /** Set when the clock first read wrong and the owner was told; cleared when it recovers. */
    clockProblemSince: ts(),
    /** EXPIRY_SCRIPTS_VERSION once router-health has upgraded this router (lib/expiry-scripts-rollout.ts). */
    expiryScriptsVersion: integer(),
    /** Rows of /admin/users needing attention at the last tick (lib/router-attention.ts). */
    attentionCount: integer(),
    attentionSince: ts(),
    attentionAlertedAt: ts(),
    createdAt: createdAt(),
    updatedAt: ts().notNull().defaultNow(),
  },
  (t) => [index().on(t.tenantId, t.createdAt), index().on(t.status)],
);

export const locations = app.table(
  "locations",
  {
    id: text().primaryKey(),
    tenantId: tenantRef(),
    name: text().notNull(),
    routerId: text().notNull(),
    active: boolean().notNull(),
    portalInstalledAt: ts(),
    portalHtmlDirectory: text(),
    portalBrandSynced: text(),
    portalPreviousProfiles: jsonb(),
    portalPreviousHtmlDirectory: text(),
    macLoginSupported: boolean(),
    // The location's name in links: the router's portal redirect, the
    // storefront's ?location=. Set once at create, never on rename, so a
    // printed QR code keeps working. Nullable only for rows created by a
    // build from before it existed; readers fall back to the id.
    publicKey: text(),
    createdAt: createdAt(),
    updatedAt: ts(),
  },
  (t) => [index().on(t.tenantId, t.createdAt), uniqueIndex().on(t.tenantId, t.publicKey)],
);

export const plans = app.table(
  "plans",
  {
    id: text().primaryKey(),
    tenantId: tenantRef(),
    locationId: text().notNull(),
    locationName: text().notNull(),
    name: text().notNull(),
    price: kobo().notNull(),
    duration: text().notNull(),
    routerDurationValue: integer().notNull(),
    routerDurationUnit: text().notNull(),
    dataLimit: text(),
    sharedUsers: text(),
    mikrotikProfile: text().notNull(),
    active: boolean().notNull(),
    sameCredentials: boolean().notNull().default(true),
    /** Null for plans nobody has placed; `sortPlans` puts them last. */
    sortOrder: integer(),
    createdAt: createdAt(),
    updatedAt: ts(),
  },
  (t) => [index().on(t.tenantId, t.locationId, t.createdAt)],
);

/* --------------------------------------------------- sales and vouchers */

export const vouchers = app.table(
  "vouchers",
  {
    id: text().primaryKey(),
    tenantId: tenantRef(),
    /** Null only for a generated code nobody bought through the platform. */
    userId: text(),
    userEmail: text(),
    /** Defaulted by the copy for vouchers from before generation. */
    source: text().notNull().default("purchase"),
    batchId: text(),
    cashSaleKobo: kobo(),
    generatedAt: ts(),
    planId: text().notNull(),
    planName: text().notNull(),
    locationId: text().notNull(),
    locationName: text().notNull(),
    username: text().notNull(),
    password: text().notNull(),
    duration: text().notNull(),
    dataLimit: text(),
    sharedUsers: text(),
    deviceMac: text(),
    status: text().notNull(),
    renewalOf: text(),
    supersededBy: text(),
    supersededAt: ts(),
    dataLimitBytes: bigint({ mode: "number" }),
    renewal: jsonb(),
    routerUserReapedAt: ts(),
    routerUserRemovedBy: text(),
    routerUserMissingSince: ts(),
    archivedAt: ts(),
    reference: text().notNull().default(""),
    failureReason: text(),
    retryCount: integer().notNull().default(0),
    lastRetryAt: ts(),
    createdAt: createdAt(),
    expiresAt: ts(),
    expiryNotifiedAt: ts(),
    expiredAt: ts(),
  },
  (t) => [
    index().on(t.tenantId, t.createdAt),
    index().on(t.tenantId, t.status, t.createdAt),
    index().on(t.tenantId, t.locationId, t.createdAt),
    index().on(t.tenantId, t.username),
    index().on(t.tenantId, t.deviceMac, t.createdAt),
    index().on(t.userId, t.createdAt),
    index().on(t.userEmail, t.createdAt),
    index().on(t.status, t.expiresAt),
    index().on(t.batchId),
  ],
);

export const payments = app.table(
  "payments",
  {
    id: text().primaryKey(),
    tenantId: tenantRef(),
    userId: text().notNull(),
    userEmail: text().notNull(),
    planId: text().notNull(),
    planName: text().notNull(),
    locationId: text().notNull(),
    locationName: text(),
    amount: kobo().notNull(),
    reference: text().notNull(),
    status: text().notNull(),
    voucherId: text(),
    payeeReference: text(),
    /** Null means the split is unknown, which is not zero. */
    platformShareKobo: kobo(),
    tenantShareKobo: kobo(),
    /** The provider's fee on the sale, as Monnify reported it through Knomad Pay. Null until reported (lib/sale-fees.ts). */
    providerFeeKobo: kobo(),
    /** The tenant's part of that fee, taken from their share: 0 when the platform bears it. Null until known. */
    tenantFeeKobo: kobo(),
    platformFeePercent: doublePrecision(),
    commissionBasis: text(),
    overflowDecision: jsonb(),
    overflowMonth: text(),
    createdAt: createdAt(),
  },
  (t) => [
    index().on(t.tenantId, t.createdAt),
    index().on(t.tenantId, t.status, t.createdAt),
    // The location filter on Transactions and /v1/payments (lib/transactions.ts).
    index().on(t.tenantId, t.locationId, t.createdAt),
    // The Amount sort on Transactions (lib/sorted-page.ts).
    index().on(t.tenantId, t.amount, t.createdAt),
    // The plan filter on Transactions, and its list of sold plans.
    index().on(t.tenantId, t.planId, t.createdAt),
    index().on(t.tenantId, t.voucherId),
    index().on(t.userId, t.createdAt),
    index().on(t.userEmail, t.createdAt),
    index().on(t.status, t.createdAt),
    index().on(t.reference),
  ],
);

export const customers = app.table(
  "customers",
  {
    tenantId: tenantRef(),
    uid: text().notNull(),
    email: text().notNull(),
    totalVouchers: integer().notNull().default(0),
    totalSpent: kobo().notNull().default(0),
    joinedAt: ts().notNull(),
    lastPurchaseAt: ts(),
    seatHeld: boolean().notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.uid] }),
    index().on(t.uid),
    index().on(t.tenantId, t.seatHeld, t.lastPurchaseAt),
    index().on(t.tenantId, t.lastPurchaseAt),
  ],
);

export const voucherCredentials = app.table(
  "voucher_credentials",
  {
    tenantId: tenantRef(),
    uid: text().notNull(),
    handle: text().notNull(),
    suffix: text().notNull(),
    password: text().notNull(),
    updatedAt: ts().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.uid] })],
);

/** A checkout's claim on a seat, until it is paid or runs out (lib/customer-seats.ts). */
export const seatHolds = app.table(
  "seat_holds",
  {
    tenantId: tenantRef(),
    uid: text().notNull(),
    expiresAt: ts().notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.uid] }), index().on(t.tenantId, t.expiresAt)],
);

/** Overflow counters per Lagos month, `YYYY-MM` (lib/customer-seats.ts). */
export const overflowMonths = app.table(
  "overflow_months",
  {
    tenantId: tenantRef(),
    month: text().notNull(),
    overflowSales: integer().notNull().default(0),
    overflowCommissionKobo: kobo().notNull().default(0),
    ratesCharged: doublePrecision().array().notNull().default(sql`'{}'::double precision[]`),
    shadowSales: integer().notNull().default(0),
    shadowCommissionKobo: kobo().notNull().default(0),
    freshSales: integer().notNull().default(0),
    refusals: integer().notNull().default(0),
    /** Claimed before the month's statement email is sent, so it goes once (lib/overflow-statement.ts). */
    statementSentAt: ts(),
    updatedAt: ts().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.month] })],
);

/** Every change to a tenant's overflow terms. Never edited (lib/overflow-terms.ts). */
export const billingTermsLog = app.table(
  "billing_terms_log",
  {
    id: text().primaryKey(),
    tenantId: tenantRef(),
    terms: jsonb().notNull(),
    source: text().notNull(),
    by: text().notNull(),
    at: ts().notNull(),
  },
  (t) => [index().on(t.tenantId, t.at)],
);

/* ------------------------------------------------ checkout and fulfilment */

/** What a buyer agreed to pay for, before the charge exists. Keyed by the payment reference. */
export const pendingPurchases = app.table(
  "pending_purchases",
  {
    reference: text().primaryKey(),
    tenantId: text().notNull(),
    userId: text().notNull(),
    userEmail: text().notNull(),
    planId: text().notNull(),
    locationId: text().notNull(),
    intent: text().notNull(),
    amountKobo: kobo().notNull(),
    priceKobo: kobo().notNull(),
    feeKobo: kobo().notNull(),
    currency: text().notNull(),
    bearer: text().notNull(),
    /** The payment fee charged to the tenant in the split, fixed at checkout; null before 2026-12-06. */
    tenantFeeKobo: kobo(),
    payeeReference: text(),
    subaccountCode: text(),
    platformShareKobo: kobo(),
    transactionChargeKobo: kobo(),
    platformFeePercent: doublePrecision(),
    commissionBasis: text(),
    overflowDecision: jsonb(),
    hookDecision: jsonb(),
    deviceIp: text(),
    deviceMac: text(),
    /** Knomad Pay's answer to starting the charge was unclear (lib/pending-purchases.ts). */
    startUnclearAt: ts(),
    startUnclearCode: text(),
    expiresAt: ts().notNull(),
    deleteAt: ts().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.deleteAt), index().on(t.tenantId, t.createdAt)],
);

/** One ledger per voucher sale, keyed by the payment reference (lib/fulfilment-runner.ts). Holds the voucher password. */
export const fulfilments = app.table(
  "fulfilments",
  {
    reference: text().primaryKey(),
    tenantId: text().notNull(),
    tenantPlanId: text(),
    state: text().notNull(),
    attempts: integer().notNull().default(0),
    leaseUntil: ts(),
    buyer: jsonb().notNull(),
    plan: jsonb().notNull(),
    location: jsonb().notNull(),
    payment: jsonb().notNull(),
    intent: jsonb().notNull(),
    router: jsonb(),
    deviceIp: text(),
    deviceMac: text(),
    autoLogin: boolean().notNull().default(false),
    autoLoginWanted: boolean(),
    activatedExpiresAt: ts(),
    paymentWritten: boolean().notNull().default(false),
    voucherWritten: boolean().notNull().default(false),
    bookkeepingApplied: boolean().notNull().default(false),
    eventsEmitted: boolean(),
    seat: boolean(),
    overflowDecision: jsonb(),
    overflowMonth: text(),
    notifiedAt: ts(),
    deleteAt: ts().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.state, t.leaseUntil), index().on(t.deleteAt)],
);

/** Charges that cleared and could not be honoured automatically, for a human. */
export const paymentReviews = app.table(
  "payment_reviews",
  {
    reference: text().primaryKey(),
    tenantId: text().notNull(),
    kind: text().notNull(),
    detail: text().notNull(),
    amountKobo: kobo().notNull(),
    currency: text().notNull(),
    buyerUid: text(),
    buyerEmail: text(),
    chargedEmail: text(),
    planId: text(),
    locationId: text(),
    deviceMac: text(),
    /** `voucher`, or `billing` for a platform charge (lib/billing-charges.ts). */
    purpose: text().notNull().default("voucher"),
    billingKind: text(),
    addonKey: text(),
    credits: integer(),
    resolution: text(),
    resolutionNote: text(),
    resolvedBy: text(),
    /** The voucher a "fulfil anyway" issued (lib/payment-reviews.ts). */
    voucherId: text(),
    resolvedAt: ts(),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.resolvedAt, t.createdAt)],
);

/** References the reconciliation job must never fulfil. Written by a human decision. */
export const reconcileSkips = app.table("reconcile_skips", {
  reference: text().primaryKey(),
  reason: text().notNull(),
  note: text(),
  createdBy: text(),
  createdAt: createdAt(),
});

/* --------------------------------------------------- the platform's money */

export const billingPlans = app.table(
  "billing_plans",
  {
    id: text().primaryKey(),
    name: text().notNull(),
    description: text().notNull().default(""),
    billingModel: text().notNull(),
    monthlyFee: kobo().notNull().default(0),
    platformFeePercent: doublePrecision().notNull().default(0),
    overflowFeePercent: doublePrecision(),
    transactionFeeFlat: kobo().notNull().default(0),
    billingInterval: text().notNull().default("monthly"),
    trialDays: integer().notNull().default(0),
    feeBearer: text(),
    internal: boolean().notNull().default(false),
    limits: jsonb()
      .notNull()
      .default({ maxLocations: null, maxRouters: null, maxCustomers: null, maxGeneratedVouchers: 0 }),
    features: jsonb().notNull().default({ customBranding: false, prioritySupport: false }),
    includedAddons: text().array().notNull().default(sql`'{}'::text[]`),
    featureList: text().array().notNull().default(sql`'{}'::text[]`),
    badge: text(),
    contactUrl: text(),
    active: boolean().notNull().default(true),
    sortOrder: integer().notNull().default(0),
    createdAt: createdAt(),
    updatedAt: ts().notNull().defaultNow(),
    archivedAt: ts(),
  },
  (t) => [index().on(t.active, t.sortOrder)],
);

/** Payments to the platform: plan periods, addons, paid signups, credits (lib/billing-charges.ts). */
export const billingCharges = app.table(
  "billing_charges",
  {
    reference: text().primaryKey(),
    /** Null for a signup charge until the tenant it pays for is created. */
    tenantId: text(),
    uid: text().notNull(),
    email: text().notNull(),
    kind: text().notNull(),
    status: text().notNull(),
    gateway: text().notNull(),
    planId: text(),
    /** A plan change: the plan it was priced from, and the paid-through time it was quoted against. */
    fromPlanId: text(),
    quotedPaidThrough: ts(),
    addonKey: text(),
    credits: integer(),
    couponCode: text(),
    amountKobo: kobo().notNull(),
    priceKobo: kobo().notNull(),
    feeKobo: kobo().notNull(),
    periodFrom: ts(),
    periodTo: ts(),
    appliedAt: ts(),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.tenantId, t.createdAt), index().on(t.status, t.createdAt)],
);

/** One entry per payment the platform keeps money from (lib/platform-revenue.ts). History: no tenant FK. */
export const platformRevenue = app.table(
  "platform_revenue",
  {
    id: text().primaryKey(),
    tenantId: text().notNull(),
    kind: text().notNull(),
    source: text().notNull(),
    method: text().notNull(),
    reference: text().notNull(),
    amountKobo: kobo().notNull(),
    feeKobo: kobo().notNull(),
    occurredAt: ts().notNull(),
    recordedAt: ts().notNull().defaultNow(),
    /** Why, for an entry a person made: a refund's reason. */
    note: text(),
  },
  (t) => [index().on(t.tenantId, t.occurredAt), index().on(t.source, t.occurredAt)],
);

export const coupons = app.table("coupons", {
  /** Normalised to upper case. */
  code: text().primaryKey(),
  description: text().notNull().default(""),
  discountType: text().notNull().default("percent"),
  discountValue: integer().notNull().default(100),
  durationDays: integer().notNull(),
  maxRedemptions: integer(),
  timesRedeemed: integer().notNull().default(0),
  expiresAt: ts(),
  active: boolean().notNull().default(true),
  createdBy: text(),
  createdAt: createdAt(),
  updatedAt: ts().notNull().defaultNow(),
});

export const feeWaivers = app.table(
  "fee_waivers",
  {
    id: text().primaryKey(),
    tenantId: tenantRef(),
    discountType: text().notNull().default("percent"),
    discountValue: integer().notNull().default(100),
    discountKobo: kobo().notNull().default(0),
    startsAt: ts().notNull(),
    endsAt: ts(),
    source: text().notNull(),
    couponCode: text(),
    reason: text().notNull().default(""),
    grantedBy: text(),
    revokedAt: ts(),
    /** When the "fee comes back soon" and "fee now due" emails went (lib/cron-jobs.ts). */
    endingNotifiedAt: ts(),
    dueNotifiedAt: ts(),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.tenantId, t.startsAt)],
);

export const addons = app.table("addons", {
  key: text().primaryKey(),
  name: text().notNull(),
  description: text().notNull().default(""),
  pricingModel: text().notNull(),
  amount: kobo().notNull().default(0),
  billingInterval: text().notNull().default("monthly"),
  active: boolean().notNull().default(true),
  sortOrder: integer().notNull().default(0),
  createdAt: createdAt(),
  updatedAt: ts().notNull().defaultNow(),
});

export const entitlements = app.table(
  "entitlements",
  {
    tenantId: tenantRef(),
    addonKey: text().notNull(),
    source: text().notNull().default("purchase"),
    status: text().notNull(),
    pricingModel: text().notNull(),
    lastPaymentRef: text(),
    amountPaid: kobo().notNull().default(0),
    grantedAt: ts().notNull(),
    currentPeriodEnd: ts(),
    pastDueSince: ts(),
    cancelledAt: ts(),
    /** The period end the renewal reminder was sent for, in ms, so it goes once (lib/cron-jobs.ts). */
    renewalNotifiedFor: bigint({ mode: "number" }),
    updatedAt: ts().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.addonKey] }), index().on(t.currentPeriodEnd)],
);

/* ---------------------------------------------------- voucher generation */

/** A batch keeps every code it printed, passwords included, in `codes`. */
export const voucherBatches = app.table(
  "voucher_batches",
  {
    id: text().primaryKey(),
    tenantId: tenantRef(),
    routerId: text().notNull(),
    locationId: text().notNull(),
    locationName: text().notNull(),
    state: text().notNull(),
    count: integer().notNull(),
    unusedCount: integer().notNull(),
    unusedValueKobo: kobo().notNull(),
    attempts: integer().notNull().default(0),
    leaseUntil: ts(),
    released: boolean().notNull().default(false),
    plan: jsonb().notNull(),
    format: jsonb().notNull(),
    reservation: jsonb().notNull(),
    createdBy: jsonb().notNull(),
    codes: jsonb().notNull(),
    finishedAt: ts(),
    createdAt: createdAt(),
  },
  (t) => [
    index().on(t.tenantId, t.createdAt),
    // The codes list filtered to one location (listBatchDetails).
    index().on(t.tenantId, t.locationId, t.createdAt),
    index().on(t.state),
  ],
);

/**
 * Every unused generated code on a router: what router-health reads each tick
 * to notice a first login. Was one document per router holding an array of
 * `username:batchId` strings.
 */
export const generatedCodes = app.table(
  "generated_codes",
  {
    tenantId: tenantRef(),
    routerId: text().notNull(),
    username: text().notNull(),
    batchId: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.routerId, t.username] }), index().on(t.tenantId), index().on(t.batchId)],
);

/** How much of a billing cycle's allowance is spent. Keyed by the cycle. */
export const generationUsage = app.table(
  "generation_usage",
  {
    tenantId: tenantRef(),
    cycleKey: text().notNull(),
    cycleStart: ts().notNull(),
    cycleEnd: ts().notNull(),
    used: integer().notNull().default(0),
    updatedAt: ts().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.cycleKey] })],
);

/** A credit balance per meter (today only "voucher-generation"). */
export const credits = app.table(
  "credits",
  {
    tenantId: tenantRef(),
    meter: text().notNull(),
    balance: integer().notNull().default(0),
    updatedAt: ts().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.meter] })],
);

/** Every change to a credit balance, and why. Never edited or deleted. */
export const creditLedger = app.table(
  "credit_ledger",
  {
    id: text().primaryKey(),
    tenantId: tenantRef(),
    /** What the credits are for: only voucher generation so far (lib/voucher-generation.ts). */
    meter: text().notNull(),
    delta: integer().notNull(),
    kind: text().notNull(),
    batchId: text(),
    note: text(),
    /** `{ uid, email }` of whoever caused it; uid null for a purchase. */
    by: jsonb(),
    amountReceivedKobo: kobo(),
    /** `{ kind, reference }` for credits bought online. */
    source: jsonb(),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.tenantId, t.createdAt)],
);

/* ------------------------------------------- stats, rolled up by the cron */

/** A tenant's daily figures for one Lagos month (`YYYY-MM`), a key per day in `days`. */
export const statsMonthly = app.table(
  "stats_monthly",
  {
    tenantId: tenantRef(),
    month: text().notNull(),
    days: jsonb().notNull().default({}),
    updatedAt: ts().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.month] })],
);

export const platformStatsMonthly = app.table("platform_stats_monthly", {
  month: text().primaryKey(),
  days: jsonb().notNull().default({}),
  updatedAt: ts().notNull().defaultNow(),
});

/* ------------------------------------------ developer platform: API, hooks */

/** Holds only a hash of the secret. Keyed by the key id embedded in the key. */
export const apiKeys = app.table(
  "api_keys",
  {
    keyId: text().primaryKey(),
    tenantId: tenantRef(),
    name: text().notNull(),
    scopes: text().array().notNull(),
    environment: text().notNull(),
    secretHash: text().notNull(),
    last4: text().notNull(),
    createdBy: text().notNull(),
    revokedAt: ts(),
    lastUsedAt: ts(),
    requestCount: integer().notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.tenantId, t.createdAt)],
);

export const hooks = app.table(
  "hooks",
  {
    id: text().primaryKey(),
    tenantId: tenantRef(),
    name: text().notNull(),
    event: text().notNull(),
    url: text().notNull(),
    linkUrl: text(),
    walledGardenSync: jsonb(),
    secretCiphertext: text().notNull(),
    secretKeyVersion: integer().notNull(),
    previousSecretCiphertext: text(),
    previousSecretKeyVersion: integer(),
    previousSecretExpiresAt: ts(),
    timeoutMs: integer().notNull(),
    failStrategy: text().notNull(),
    planIds: text().array(),
    locationIds: text().array(),
    active: boolean().notNull(),
    breakerAlertedAt: ts(),
    createdBy: text().notNull(),
    createdAt: createdAt(),
    updatedAt: ts(),
  },
  (t) => [index().on(t.tenantId)],
);

/** One per decision-hook call; never the tenant's raw response. Purged after 30 days. */
export const hookCalls = app.table(
  "hook_calls",
  {
    id: text().primaryKey(),
    tenantId: text().notNull(),
    hookId: text().notNull(),
    requestId: text().notNull(),
    outcome: text().notNull(),
    httpStatus: integer(),
    latencyMs: integer().notNull().default(0),
    error: text(),
    reason: text(),
    code: text(),
    uid: text(),
    planId: text(),
    locationId: text(),
    createdAt: createdAt(),
    deleteAt: ts().notNull(),
  },
  (t) => [index().on(t.hookId, t.createdAt), index().on(t.deleteAt)],
);

/** A single-use "Verify with <business>" state. Keyed by the 48-hex state. */
export const hookLinkStates = app.table(
  "hook_link_states",
  {
    state: text().primaryKey(),
    tenantId: text().notNull(),
    hookId: text().notNull(),
    uid: text().notNull(),
    returnTo: text().notNull(),
    expiresAt: ts().notNull(),
    usedAt: ts(),
    createdAt: createdAt(),
    deleteAt: ts().notNull(),
  },
  (t) => [index().on(t.deleteAt)],
);

/** Which of the tenant's own customers each of ours is, as the tenant vouched. */
export const customerLinks = app.table(
  "customer_links",
  {
    tenantId: tenantRef(),
    uid: text().notNull(),
    externalId: text().notNull(),
    hookId: text().notNull(),
    linkedAt: ts().notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.uid] })],
);

export const webhookEndpoints = app.table(
  "webhook_endpoints",
  {
    id: text().primaryKey(),
    tenantId: tenantRef(),
    url: text().notNull(),
    description: text().notNull().default(""),
    events: text().array().notNull(),
    secretCiphertext: text().notNull(),
    secretKeyVersion: integer().notNull(),
    previousSecretCiphertext: text(),
    previousSecretKeyVersion: integer(),
    previousSecretExpiresAt: ts(),
    active: boolean().notNull(),
    disabledReason: text(),
    /** Written by the code; no copied endpoint had these yet. */
    disabledAt: ts(),
    failingSince: ts(),
    createdBy: text(),
    createdAt: createdAt(),
    updatedAt: ts(),
  },
  (t) => [index().on(t.tenantId)],
);

/** One per fact, with a deterministic id. Purged after 30 days. */
export const webhookEvents = app.table(
  "webhook_events",
  {
    id: text().primaryKey(),
    tenantId: text().notNull(),
    type: text().notNull(),
    subjectId: text().notNull(),
    data: jsonb().notNull(),
    createdAt: createdAt(),
    deleteAt: ts().notNull(),
  },
  (t) => [index().on(t.deleteAt)],
);

/** One per endpoint per event, with its own retry schedule. Purged after 30 days. */
export const webhookDeliveries = app.table(
  "webhook_deliveries",
  {
    id: text().primaryKey(),
    tenantId: text().notNull(),
    endpointId: text().notNull(),
    eventId: text().notNull(),
    type: text().notNull(),
    status: text().notNull(),
    attempts: integer().notNull().default(0),
    nextAttemptAt: ts().notNull(),
    leaseUntil: ts(),
    lastStatus: integer(),
    lastError: text(),
    lastAttemptAt: ts(),
    deliveredAt: ts(),
    createdAt: createdAt(),
    deleteAt: ts().notNull(),
  },
  (t) => [
    index().on(t.endpointId, t.createdAt),
    index().on(t.status, t.nextAttemptAt),
    index().on(t.deleteAt),
  ],
);

/* --------------------------------------------------------- the platform */

/**
 * The platform's settings: one row, id "config" as the Firestore document
 * was. Nested settings stay `jsonb`, parsed by `PlatformConfigSchema`.
 */
export const platformConfig = app.table("platform_config", {
  id: text().primaryKey(),
  feeBearer: text().notNull().default("platform"),
  wireguard: jsonb().notNull(),
  processingFeePassthrough: jsonb().notNull(),
  planFeeGraceDays: integer().notNull().default(3),
  serverCheckoutRequiredSince: ts(),
  overflowBilling: text().notNull().default("off"),
  fairPlanChanges: boolean().notNull().default(true),
  voucherGeneration: jsonb().notNull(),
  updatedAt: ts(),
});

/**
 * Email switches and email settings, one row each, ids as the Firestore
 * documents were. A row uses only the columns that belong to it.
 */
export const emailConfig = app.table("email_config", {
  id: text().primaryKey(),
  /** The switches document: catalog key to `{ enabled, updatedAt }`. */
  templates: jsonb(),
  alertRecipients: text().array(),
  supportEmail: text(),
  /** The provider's daily sending limit, typed in on the page; only the meter reads it. */
  dailySendLimit: integer(),
  updatedAt: ts(),
});

/** Emails sent per UTC day, one per recipient (lib/email-usage.ts). Counters only. */
export const emailUsage = app.table("email_usage", {
  /** YYYY-MM-DD, UTC. */
  day: text().primaryKey(),
  sent: integer().notNull().default(0),
  dropped: integer().notNull().default(0),
  failed: integer().notNull().default(0),
  updatedAt: ts(),
});

/** One per WireGuard peer this app asked the VPS for, keyed by a hash of its public key. */
export const wgPeers = app.table(
  "wg_peers",
  {
    id: text().primaryKey(),
    tenantId: text().notNull(),
    routerId: text(),
    publicKey: text().notNull(),
    assignedIp: text().notNull(),
    backfilled: boolean().notNull().default(false),
    releasedAt: ts(),
    /** When a router took this tunnel. Written by readPeerForClaim; no copied document had it. */
    claimedAt: ts(),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.tenantId), index().on(t.assignedIp)],
);

/** "Was this helpful?" counters, one row per docs section. */
export const docsFeedback = app.table("docs_feedback", {
  id: text().primaryKey(),
  group: text().notNull(),
  title: text().notNull(),
  yes: integer().notNull().default(0),
  no: integer().notNull().default(0),
  lastYesAt: ts(),
  lastNoAt: ts(),
  updatedAt: ts().notNull().defaultNow(),
});

/** Cron jobs' own bookkeeping, such as voucher-reap's cursor and retry list. */
export const cronState = app.table("cron_state", {
  id: text().primaryKey(),
  data: jsonb().notNull().default({}),
  expiresAt: ts(),
  updatedAt: ts().notNull().defaultNow(),
});
