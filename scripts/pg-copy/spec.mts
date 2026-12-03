/**
 * How every Firestore collection maps onto a Postgres table. Shared by the
 * forward copy (to-postgres.mts) and the rollback copy (to-firestore.mts), so
 * the two cannot disagree. docs/plans/supabase-migration.md, phase 2.
 *
 * The default needs no entry: a document field goes to the column with the
 * same camelCase key in lib/db-schema.ts. Everything that is not the default
 * is written here, and the copy fails on anything it was not told about:
 *
 * - a field with no column and no `drop` entry (data would be lost);
 * - a Timestamp nested inside a jsonb column at a path not in `nestedDates`
 *   (jsonb holds ISO strings, and the rollback must know which to turn back);
 * - a collection, top-level or under a tenant, with no spec and no `SKIPPED`
 *   entry.
 */
import type { Table } from "drizzle-orm";
import * as t from "../../lib/db-schema";

export type Source = { top: string } | { sub: string };

export interface Spec {
  table: Table;
  /** Key of the table in lib/db-schema.ts, for messages. */
  name: string;
  from: Source;
  /** The column that receives the document id. */
  idColumn: string;
  /** The documents also store their id as a field (named as the id column). */
  idInDoc?: boolean;
  /** Subcollection documents also store `tenantId` as a field. */
  tenantIdInDoc?: boolean;
  /** On the way back, leave a null column out of the document instead of writing null. */
  omitNulls?: boolean;
  /** Document field -> column key, where they differ. */
  rename?: Record<string, string>;
  /** Fields with no column, on purpose, and why. */
  drop?: Record<string, string>;
  /**
   * Paths of Timestamps inside jsonb columns: `column.a.b`, `*` for any one
   * map key, `[]` for array items. A path is matched key by key, so a key that
   * itself contains a dot (`customer.welcome`) is still one `*`.
   */
  nestedDates?: string[];
  /** A column that receives every field not otherwise mapped, as jsonb. */
  rest?: string;
  /** Rewrites applied to the row after mapping. Each one is a documented normalisation. */
  normalise?: (row: Record<string, unknown>) => void;
  /** One document becomes several rows (and back). */
  explode?: {
    toRows: (docId: string, data: Record<string, unknown>, tenantId: string) => Record<string, unknown>[];
    toDocs: (rows: Record<string, unknown>[]) => { id: string; tenantId: string; data: Record<string, unknown> }[];
  };
}

/** Collections that have no table, and why. Checked: anything else unmapped fails the copy. */
export const SKIPPED: Record<string, string> = {
  tenantSlugs: "replaced by UNIQUE on tenants.slug",
  tenantOwners: "replaced by UNIQUE on tenants.owner_uid",
  "tenants/*/capacityLocks": "replaced by locking the tenant row",
};

const top = (name: string): Source => ({ top: name });
const sub = (name: string): Source => ({ sub: name });

export const SPECS: Spec[] = [
  // Tenants first: everything with a tenant_id references it.
  {
    table: t.tenants,
    name: "tenants",
    from: top("tenants"),
    idColumn: "id",
    nestedDates: [
      "scheduledPlanChange.effectiveAt",
      "scheduledPlanChange.requestedAt",
      "overflow.startsAt",
      "customerLimitNotice.sentAt",
    ],
  },
  {
    table: t.users,
    name: "users",
    from: top("users"),
    idColumn: "uid",
    idInDoc: true,
    // Legacy: "admin" has meant "owner" since roles were renamed, translated on
    // every read and never migrated (docs/data-model.md). Normalised here.
    normalise: (row) => {
      if (row.role === "admin") row.role = "owner";
    },
  },
  { table: t.routers, name: "routers", from: sub("routers"), idColumn: "id" },
  { table: t.locations, name: "locations", from: sub("locations"), idColumn: "id" },
  { table: t.plans, name: "plans", from: sub("plans"), idColumn: "id" },
  {
    table: t.vouchers,
    name: "vouchers",
    from: sub("vouchers"),
    idColumn: "id",
    tenantIdInDoc: true,
    nestedDates: ["renewal.previousExpiresAt"],
    // Vouchers from before generation have no `source`; every one was a sale.
    normalise: (row) => {
      if (row.source === undefined) row.source = "purchase";
    },
  },
  { table: t.payments, name: "payments", from: sub("payments"), idColumn: "id", tenantIdInDoc: true },
  { table: t.customers, name: "customers", from: sub("customers"), idColumn: "uid", idInDoc: true },
  { table: t.voucherCredentials, name: "voucherCredentials", from: sub("voucherCredentials"), idColumn: "uid" },
  { table: t.seatHolds, name: "seatHolds", from: sub("seatHolds"), idColumn: "uid", idInDoc: true },
  { table: t.overflowMonths, name: "overflowMonths", from: sub("overflowMonths"), idColumn: "month" },
  {
    table: t.billingTermsLog,
    name: "billingTermsLog",
    from: sub("billingTermsLog"),
    idColumn: "id",
    nestedDates: ["terms.startsAt"],
  },
  {
    table: t.pendingPurchases,
    name: "pendingPurchases",
    from: top("pendingPurchases"),
    idColumn: "reference",
    idInDoc: true,
  },
  {
    table: t.fulfilments,
    name: "fulfilments",
    from: top("fulfilments"),
    idColumn: "reference",
    idInDoc: true,
    nestedDates: ["intent.expiresAt", "intent.voucherBase.renewal.previousExpiresAt"],
  },
  { table: t.paymentReviews, name: "paymentReviews", from: top("paymentReviews"), idColumn: "reference", idInDoc: true },
  { table: t.reconcileSkips, name: "reconcileSkips", from: top("reconcileSkips"), idColumn: "reference", idInDoc: true },
  { table: t.billingPlans, name: "billingPlans", from: top("billingPlans"), idColumn: "id" },
  { table: t.billingCharges, name: "billingCharges", from: top("billingCharges"), idColumn: "reference", idInDoc: true },
  { table: t.platformRevenue, name: "platformRevenue", from: top("platformRevenue"), idColumn: "id" },
  { table: t.coupons, name: "coupons", from: top("coupons"), idColumn: "code" },
  { table: t.feeWaivers, name: "feeWaivers", from: sub("feeWaivers"), idColumn: "id" },
  { table: t.addons, name: "addons", from: top("addons"), idColumn: "key" },
  { table: t.entitlements, name: "entitlements", from: sub("entitlements"), idColumn: "addonKey", idInDoc: true },
  {
    table: t.voucherBatches,
    name: "voucherBatches",
    from: sub("voucherBatches"),
    idColumn: "id",
    tenantIdInDoc: true,
    nestedDates: ["codes.[].activatedAt", "codes.[].voidedAt"],
  },
  {
    table: t.generatedCodes,
    name: "generatedCodes",
    from: sub("generatedCodeIndex"),
    idColumn: "routerId",
    drop: { updatedAt: "when the index was last written; derivable, and rewritten on the way back" },
    explode: {
      // `entries` is an array of "username:batchId". Batch ids never contain a
      // colon, so the last one splits them.
      toRows: (docId, data, tenantId) =>
        ((data.entries as string[] | undefined) ?? []).map((entry) => {
          const at = entry.lastIndexOf(":");
          if (at <= 0) throw new Error(`generatedCodeIndex/${docId}: entry without a batch id`);
          return { tenantId, routerId: docId, username: entry.slice(0, at), batchId: entry.slice(at + 1) };
        }),
      toDocs: (rows) => {
        const byRouter = new Map<string, { tenantId: string; entries: string[] }>();
        for (const r of rows) {
          const e = byRouter.get(r.routerId as string) ?? { tenantId: r.tenantId as string, entries: [] };
          e.entries.push(`${r.username}:${r.batchId}`);
          byRouter.set(r.routerId as string, e);
        }
        return [...byRouter].map(([id, e]) => ({
          id,
          tenantId: e.tenantId,
          data: { entries: e.entries, updatedAt: new Date() },
        }));
      },
    },
  },
  { table: t.generationUsage, name: "generationUsage", from: sub("generationUsage"), idColumn: "cycleKey" },
  { table: t.credits, name: "credits", from: sub("credits"), idColumn: "meter" },
  { table: t.creditLedger, name: "creditLedger", from: sub("creditLedger"), idColumn: "id" },
  { table: t.statsMonthly, name: "statsMonthly", from: sub("statsMonthly"), idColumn: "month" },
  {
    table: t.platformStatsMonthly,
    name: "platformStatsMonthly",
    from: top("platformStatsMonthly"),
    idColumn: "month",
  },
  { table: t.apiKeys, name: "apiKeys", from: top("apiKeys"), idColumn: "keyId" },
  { table: t.hooks, name: "hooks", from: sub("hooks"), idColumn: "id" },
  { table: t.hookCalls, name: "hookCalls", from: top("hookCalls"), idColumn: "id" },
  { table: t.hookLinkStates, name: "hookLinkStates", from: top("hookLinkStates"), idColumn: "state" },
  { table: t.customerLinks, name: "customerLinks", from: sub("customerLinks"), idColumn: "uid" },
  { table: t.webhookEndpoints, name: "webhookEndpoints", from: sub("webhookEndpoints"), idColumn: "id" },
  { table: t.webhookEvents, name: "webhookEvents", from: top("webhookEvents"), idColumn: "id" },
  { table: t.webhookDeliveries, name: "webhookDeliveries", from: top("webhookDeliveries"), idColumn: "id" },
  { table: t.platformConfig, name: "platformConfig", from: top("platform"), idColumn: "id" },
  {
    table: t.emailConfig,
    name: "emailConfig",
    from: top("emailConfig"),
    idColumn: "id",
    // Two different documents share the table; each uses only its own columns.
    omitNulls: true,
    nestedDates: ["templates.*.updatedAt"],
  },
  { table: t.wgPeers, name: "wgPeers", from: top("wgPeers"), idColumn: "id" },
  { table: t.docsFeedback, name: "docsFeedback", from: top("docsFeedback"), idColumn: "id" },
  // voucher-reap's cursor is `expiresAt`; everything else it keeps goes in `data`.
  { table: t.cronState, name: "cronState", from: top("cronState"), idColumn: "id", rest: "data", omitNulls: true },
];

export function sourceLabel(from: Source): string {
  return "top" in from ? from.top : `tenants/*/${from.sub}`;
}

/** Matches a concrete jsonb path, one entry per key (`[]` for an array item), against a pattern. */
export function pathMatches(pattern: string, path: string[]): boolean {
  const p = pattern.split(".");
  return p.length === path.length && p.every((seg, i) => seg === "*" || seg === path[i]);
}
