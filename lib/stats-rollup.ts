/**
 * Daily sales figures, stored one document per Lagos month.
 *
 * `tenants/{id}/statsMonthly/2026-11` and `platformStatsMonthly/2026-11`,
 * each holding `days: { "01": {...}, "02": {...} }`. The dashboards read a
 * month as one document instead of re-aggregating it on every load, and the
 * same document is a month of daily history for a chart, for free.
 *
 * Written by the sales-digest cron for the two days before today, never by
 * the sale itself: nothing on the payment path changes, no sale costs an
 * extra write, and no single document takes a write from every tenant at
 * once. The source of truth stays `payments`, `vouchers` and the revenue
 * ledger; a day here is a cached aggregation of them, and re-running a day
 * overwrites it with the same answer. `npm run stats:backfill` builds past
 * months the same way.
 *
 * The flow figures (money in, vouchers sold) can be recomputed for any past
 * day. The snapshot figures (active vouchers, MRR, tenant counts) cannot:
 * they are what was true when the job ran, about 07:00 Lagos the morning
 * after, and are only ever written for yesterday. A night the job misses is
 * a snapshot lost for good, and a gap the dashboards cover live.
 *
 * Cost, per night: 3 aggregations per tenant per day recomputed plus 2
 * snapshot counts, one write per tenant; the platform adds 5 per day and 4
 * snapshot figures. Every aggregation bills one read per 1000 entries.
 */
import { and, count, eq, gte, lt, sql, type AnyColumn } from "drizzle-orm";
import { db } from "@/lib/db";
import { payments, platformRevenue, platformStatsMonthly, statsMonthly, tenants, vouchers } from "@/lib/db-schema";
import type { RevenueSource } from "@/lib/platform-revenue";
import { displayZoneDateKey, endOfDisplayZoneDate, startOfDisplayZoneDate } from "@/lib/utils";
import { addDays, dayKey, dayOfMonth, monthKeyOf, type MonthDays, type MonthKey } from "@/lib/stats-period";

/* ------------------------------------------------------------------ shapes */

/** Money a tenant took and vouchers they sold, over some window. */
export const TENANT_FLOW_FIELDS = ["onlineKobo", "cashKobo", "vouchersSold"] as const;
export type TenantFlowField = (typeof TENANT_FLOW_FIELDS)[number];
export type TenantFlow = Record<TenantFlowField, number>;

/** End-of-day state, recorded the morning after. */
export interface TenantSnapshot {
  activeVouchers: number;
  failedVouchers: number;
}

/**
 * A tenant's flow split by location id, for the "By location" card
 * (lib/location-breakdown.ts). Keyed by id, not name, so a rename needs no
 * rewrite; a location with no sales that day is absent rather than zero.
 */
export type LocationFlows = Record<string, TenantFlow>;

/**
 * `byLocation` is missing on days stored before the breakdown existed
 * (2026-12); readers treat such a day as unknown, never as no sales.
 */
export type TenantDay = TenantFlow & Partial<TenantSnapshot> & { byLocation?: LocationFlows };

/** What tenants paid the platform, by source, plus what they sold. */
export const PLATFORM_INCOME_FIELDS = [
  "commissionKobo",
  "planKobo",
  "addonKobo",
  "creditsKobo",
] as const;
export const PLATFORM_FLOW_FIELDS = [
  ...PLATFORM_INCOME_FIELDS,
  "salesKobo",
  "vouchersSold",
  "newTenants",
] as const;
export type PlatformIncomeField = (typeof PLATFORM_INCOME_FIELDS)[number];
export type PlatformFlowField = (typeof PLATFORM_FLOW_FIELDS)[number];
export type PlatformIncome = Record<PlatformIncomeField, number>;
export type PlatformFlow = Record<PlatformFlowField, number>;

export interface PlatformSnapshot {
  totalTenants: number;
  activeTenants: number;
  suspendedTenants: number;
  mrrKobo: number;
  activeVouchers: number;
}

export type PlatformDay = PlatformFlow & Partial<PlatformSnapshot>;

const INCOME_SOURCE: Record<PlatformIncomeField, RevenueSource> = {
  commissionKobo: "commission",
  planKobo: "plan",
  addonKobo: "addon",
  creditsKobo: "credits",
};

/* ----------------------------------------------------------------- queries */

/** A sum that is 0 over no rows, as Firestore's was. */
function sumOf(column: AnyColumn) {
  return sql<number>`coalesce(sum(${column}), 0)`.mapWith(Number);
}

/**
 * A tenant's sales from `start` up to `end` (exclusive), or up to now.
 *
 * The aggregations `getTenantStats` has always run for "today", with a
 * different lower bound and sometimes an upper one, so they ride the same
 * indexes: `payments (status, createdAt)` and `vouchers (createdAt,
 * cashSaleKobo)`, plus a plain count on `createdAt`. A generated voucher's `createdAt` is its first use, so a
 * printed card counts on the day it was sold, as everywhere else.
 */
export async function tenantFlowBetween(
  tenantId: string,
  start: Date,
  end: Date | null
): Promise<TenantFlow> {
  // In Firestore the voucher count had to be its own query: beside a sum it
  // saw only the documents with the summed field. In SQL count(*) counts
  // every row whatever sum() skips, so the two share one.
  const [[online], [sold]] = await Promise.all([
    db()
      .select({ total: sumOf(payments.amount) })
      .from(payments)
      .where(
        and(
          eq(payments.tenantId, tenantId),
          eq(payments.status, "success"),
          gte(payments.createdAt, start),
          end ? lt(payments.createdAt, end) : undefined
        )
      ),
    db()
      .select({ cash: sumOf(vouchers.cashSaleKobo), n: count() })
      .from(vouchers)
      .where(
        and(
          eq(vouchers.tenantId, tenantId),
          gte(vouchers.createdAt, start),
          end ? lt(vouchers.createdAt, end) : undefined
        )
      ),
  ]);

  return { onlineKobo: online.total, cashKobo: sold.cash, vouchersSold: sold.n };
}

/**
 * The same figures as `tenantFlowBetween`, grouped by location, with the
 * total summed from the groups: the same two queries, so storing the
 * breakdown costs the nightly job nothing, and the parts always add up to
 * the whole. Rides the `(tenant_id, location_id, created_at)` indexes.
 */
export async function tenantFlowsBetween(
  tenantId: string,
  start: Date,
  end: Date | null
): Promise<{ total: TenantFlow; byLocation: LocationFlows }> {
  const [online, sold] = await Promise.all([
    db()
      .select({ locationId: payments.locationId, total: sumOf(payments.amount) })
      .from(payments)
      .where(
        and(
          eq(payments.tenantId, tenantId),
          eq(payments.status, "success"),
          gte(payments.createdAt, start),
          end ? lt(payments.createdAt, end) : undefined
        )
      )
      .groupBy(payments.locationId),
    db()
      .select({ locationId: vouchers.locationId, cash: sumOf(vouchers.cashSaleKobo), n: count() })
      .from(vouchers)
      .where(
        and(
          eq(vouchers.tenantId, tenantId),
          gte(vouchers.createdAt, start),
          end ? lt(vouchers.createdAt, end) : undefined
        )
      )
      .groupBy(vouchers.locationId),
  ]);

  const byLocation: LocationFlows = {};
  const at = (id: string) => (byLocation[id] ??= { onlineKobo: 0, cashKobo: 0, vouchersSold: 0 });
  for (const row of online) at(row.locationId).onlineKobo += row.total;
  for (const row of sold) {
    at(row.locationId).cashKobo += row.cash;
    at(row.locationId).vouchersSold += row.n;
  }
  const total: TenantFlow = { onlineKobo: 0, cashKobo: 0, vouchersSold: 0 };
  for (const flow of Object.values(byLocation)) {
    for (const f of TENANT_FLOW_FIELDS) total[f] += flow[f];
  }
  return { total, byLocation };
}

/**
 * The revenue ledger from `start` up to `end` (exclusive), or up to now, by
 * source. One aggregation per source on the `(source, occurredAt,
 * amountKobo)` index that `getPlatformRevenue` already uses.
 */
export async function platformIncomeBetween(
  start: Date,
  end: Date | null
): Promise<PlatformIncome> {
  const rows = await db()
    .select({ source: platformRevenue.source, total: sumOf(platformRevenue.amountKobo) })
    .from(platformRevenue)
    .where(and(gte(platformRevenue.occurredAt, start), end ? lt(platformRevenue.occurredAt, end) : undefined))
    .groupBy(platformRevenue.source);
  const bySource = new Map(rows.map((r) => [r.source, r.total]));
  return Object.fromEntries(
    PLATFORM_INCOME_FIELDS.map((field) => [field, bySource.get(INCOME_SOURCE[field]) ?? 0])
  ) as PlatformIncome;
}

/** Tenants created in the window. Single-field range, no composite index. */
export async function newTenantsBetween(start: Date, end: Date | null): Promise<number> {
  const [row] = await db()
    .select({ n: count() })
    .from(tenants)
    .where(and(gte(tenants.createdAt, start), end ? lt(tenants.createdAt, end) : undefined));
  return row.n;
}

export async function tenantSnapshot(tenantId: string): Promise<TenantSnapshot> {
  const [row] = await db()
    .select({
      active: sql<number>`count(*) filter (where ${vouchers.status} = 'active')`.mapWith(Number),
      failed: sql<number>`count(*) filter (where ${vouchers.status} = 'failed')`.mapWith(Number),
    })
    .from(vouchers)
    .where(eq(vouchers.tenantId, tenantId));
  return { activeVouchers: row.active, failedVouchers: row.failed };
}

export async function platformSnapshot(): Promise<PlatformSnapshot> {
  const [[t], activeVouchers] = await Promise.all([tenantCounts(), countActiveVouchers()]);
  return {
    totalTenants: t.total,
    activeTenants: t.active,
    suspendedTenants: t.suspended,
    mrrKobo: t.mrr,
    activeVouchers,
  };
}

/** Tenants by status, and the monthly fees of the active ones, in one pass. */
export function tenantCounts() {
  const where = (status: string) => sql`count(*) filter (where ${tenants.status} = ${status})`;
  return db()
    .select({
      total: count(),
      active: sql<number>`${where("active")}`.mapWith(Number),
      suspended: sql<number>`${where("suspended")}`.mapWith(Number),
      pending: sql<number>`${where("pending")}`.mapWith(Number),
      mrr: sql<number>`coalesce(sum(${tenants.monthlyFee}) filter (where ${tenants.status} = 'active'), 0)`.mapWith(Number),
    })
    .from(tenants);
}

/** Active vouchers across every tenant. */
export async function countActiveVouchers(): Promise<number> {
  const [row] = await db().select({ n: count() }).from(vouchers).where(eq(vouchers.status, "active"));
  return row.n;
}

/* ------------------------------------------------------- month documents */

function asDays<T>(days: unknown): MonthDays<T> {
  return days && typeof days === "object" ? (days as MonthDays<T>) : {};
}

export async function readTenantMonth(tenantId: string, month: MonthKey): Promise<MonthDays<TenantDay>> {
  const [row] = await db()
    .select({ days: statsMonthly.days })
    .from(statsMonthly)
    .where(and(eq(statsMonthly.tenantId, tenantId), eq(statsMonthly.month, month)));
  return asDays(row?.days);
}

export async function readPlatformMonth(month: MonthKey): Promise<MonthDays<PlatformDay>> {
  const [row] = await db()
    .select({ days: platformStatsMonthly.days })
    .from(platformStatsMonthly)
    .where(eq(platformStatsMonthly.month, month));
  return asDays(row?.days);
}

/**
 * Merged as the Firestore merge write did: other days are kept, and a day
 * keeps any field this write does not carry (its snapshot figures, when the
 * day is rewritten without them).
 */
function mergeDays(stored: unknown, fresh: Record<string, object>): Record<string, object> {
  const out = { ...asDays<object>(stored) } as Record<string, object>;
  for (const [day, figures] of Object.entries(fresh)) out[day] = { ...(out[day] ?? {}), ...figures };
  return out;
}

function groupByMonth<T extends object>(days: Array<{ dateKey: string; figures: T }>): Map<MonthKey, Record<string, T>> {
  const byMonth = new Map<MonthKey, Record<string, T>>();
  for (const { dateKey, figures } of days) {
    const month = monthKeyOf(dateKey);
    if (!byMonth.has(month)) byMonth.set(month, {});
    byMonth.get(month)![dayKey(dayOfMonth(dateKey))] = figures;
  }
  return byMonth;
}

/** Lagos midnight to Lagos midnight for one calendar date. */
export function dayBounds(dateKey: string): { start: Date; end: Date } {
  const start = startOfDisplayZoneDate(dateKey);
  const last = endOfDisplayZoneDate(dateKey);
  if (!start || !last) throw new Error(`not a date: ${dateKey}`);
  return { start, end: new Date(last.getTime() + 1) };
}

/* ------------------------------------------------------------------ writers */

/** Stores computed days for a tenant. One write per month touched. */
export async function writeTenantDays(
  tenantId: string,
  days: Array<{ dateKey: string; figures: TenantDay }>
): Promise<void> {
  for (const [month, fresh] of groupByMonth(days)) {
    const theMonth = and(eq(statsMonthly.tenantId, tenantId), eq(statsMonthly.month, month));
    await db().transaction(async (tx) => {
      // Created empty first so there is always a row to lock, and two
      // writers of one month merge one after the other.
      await tx.insert(statsMonthly).values({ tenantId, month, days: {} }).onConflictDoNothing();
      const [row] = await tx.select({ days: statsMonthly.days }).from(statsMonthly).where(theMonth).for("update");
      await tx.update(statsMonthly).set({ days: mergeDays(row.days, fresh), updatedAt: new Date() }).where(theMonth);
    });
  }
}

/** Stores computed days for the platform. One write per month touched. */
export async function writePlatformDays(
  days: Array<{ dateKey: string; figures: PlatformDay }>
): Promise<void> {
  for (const [month, fresh] of groupByMonth(days)) {
    const theMonth = eq(platformStatsMonthly.month, month);
    await db().transaction(async (tx) => {
      await tx.insert(platformStatsMonthly).values({ month, days: {} }).onConflictDoNothing();
      const [row] = await tx.select({ days: platformStatsMonthly.days }).from(platformStatsMonthly).where(theMonth).for("update");
      await tx.update(platformStatsMonthly).set({ days: mergeDays(row.days, fresh), updatedAt: new Date() }).where(theMonth);
    });
  }
}

/**
 * Recomputes a tenant's flow figures for each date and stores them. When
 * `snapshotFor` is one of the dates, today's state is recorded against it.
 */
export async function rollupTenantDays(
  tenantId: string,
  dateKeys: string[],
  snapshotFor: string | null
): Promise<TenantFlow[]> {
  const days = await Promise.all(
    dateKeys.map((key) => {
      const { start, end } = dayBounds(key);
      return tenantFlowsBetween(tenantId, start, end);
    })
  );
  const snapshot = snapshotFor && dateKeys.includes(snapshotFor) ? await tenantSnapshot(tenantId) : null;
  await writeTenantDays(
    tenantId,
    dateKeys.map((dateKey, i) => {
      const figures: TenantDay = { ...days[i].total, byLocation: days[i].byLocation };
      return { dateKey, figures: dateKey === snapshotFor && snapshot ? { ...figures, ...snapshot } : figures };
    })
  );
  return days.map((d) => d.total);
}

/**
 * The platform's days. `sales` is every tenant's flow for the same dates,
 * summed by the caller from the tenant rollups it just did, so the platform
 * total never re-queries what the tenants' figures already hold.
 */
export async function rollupPlatformDays(
  dateKeys: string[],
  sales: Array<{ salesKobo: number; vouchersSold: number }>,
  snapshotFor: string | null
): Promise<void> {
  const figures = await Promise.all(
    dateKeys.map(async (key, i) => {
      const { start, end } = dayBounds(key);
      const [income, newTenants] = await Promise.all([
        platformIncomeBetween(start, end),
        newTenantsBetween(start, end),
      ]);
      return { ...income, ...sales[i], newTenants } satisfies PlatformFlow;
    })
  );
  const snapshot = snapshotFor && dateKeys.includes(snapshotFor) ? await platformSnapshot() : null;
  await writePlatformDays(
    dateKeys.map((dateKey, i) => ({
      dateKey,
      figures: dateKey === snapshotFor && snapshot ? { ...figures[i], ...snapshot } : figures[i],
    }))
  );
}

/**
 * The nightly pass, run from the sales-digest cron: yesterday and the day
 * before, for every tenant given and for the platform.
 *
 * Two days rather than one so a night the job misses is filled in the next
 * morning. Past that, the dashboards count the gap live (lib/stats-period.ts)
 * and the backfill script restores it.
 *
 * Partial failure is fine, as in every job: one tenant's error is named and
 * the rest carry on. The platform's sales total is then short by that
 * tenant, so its days are skipped too rather than written wrong.
 */
export async function runStatsRollup(
  tenantIds: string[],
  now: Date = new Date()
): Promise<{ tenants: number; errors: string[] }> {
  const yesterday = addDays(displayZoneDateKey(now), -1);
  const dateKeys = [addDays(yesterday, -1), yesterday];
  const errors: string[] = [];
  const sales = dateKeys.map(() => ({ salesKobo: 0, vouchersSold: 0 }));
  let tenants = 0;

  for (const tenantId of tenantIds) {
    try {
      const flows = await rollupTenantDays(tenantId, dateKeys, yesterday);
      flows.forEach((flow, i) => {
        sales[i].salesKobo += flow.onlineKobo + flow.cashKobo;
        sales[i].vouchersSold += flow.vouchersSold;
      });
      tenants += 1;
    } catch (error) {
      errors.push(`stats rollup, tenant ${tenantId}: ${String(error)}`);
    }
  }

  if (errors.length === 0) {
    try {
      await rollupPlatformDays(dateKeys, sales, yesterday);
    } catch (error) {
      errors.push(`stats rollup, platform: ${String(error)}`);
    }
  } else {
    errors.push("stats rollup, platform: skipped, a tenant failed and its sales total would be short");
  }

  return { tenants, errors };
}
