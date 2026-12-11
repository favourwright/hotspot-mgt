/**
 * The figures on the two overview pages: the tenant's /admin and the
 * superadmin's /superadmin.
 *
 * Money and sales are "this month so far", in Lagos, with the same point
 * last month beside them; all-time totals belong to the pages these cards
 * link to, which filter by date. State (active vouchers, failed, tenants by
 * status, MRR) is live, because "now" is the only useful answer for it.
 *
 * A month is read as its stored days (lib/stats-rollup.ts) plus a live
 * aggregation from the first day the store does not have, so the figure is
 * exact whether or not the nightly job has run (lib/stats-period.ts).
 *
 * Queries, per call: tenant 2 month documents + 3 live aggregations
 * (6 before the nightly job has caught up) + 5 counts, the live tail grouped
 * by location so the "By location" card costs nothing more (2 more only for
 * a month stored before the breakdown existed, lib/location-breakdown.ts); platform 2 month
 * documents + 4 live sums (8 before the job) + 7 counts and sums. Not cached:
 * every view reads the database.
 */
import { count, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { locations, plans, routers } from "@/lib/db-schema";
import { displayZoneDateKey, startOfDisplayZoneDate } from "@/lib/utils";
import {
  addDays,
  addFigures,
  dateKeyFor,
  dayKey,
  dayOfMonth,
  daysInMonth,
  monthKeyOf,
  previousMonthKey,
  runningTotals,
  samePointLastMonth,
  splitMonthToDate,
  storedDay,
  windowKeys,
  type MonthDays,
  type MonthKey,
} from "@/lib/stats-period";
import {
  PLATFORM_INCOME_FIELDS,
  TENANT_FLOW_FIELDS,
  countActiveVouchers,
  tenantCounts,
  newTenantsBetween,
  platformIncomeBetween,
  readPlatformMonth,
  readTenantMonth,
  tenantFlowBetween,
  tenantFlowsBetween,
  tenantSnapshot,
  type PlatformDay,
  type PlatformIncome,
  type TenantDay,
  type TenantFlow,
} from "@/lib/stats-rollup";
import { monthByLocation, rankLocations, type LocationShare } from "@/lib/location-breakdown";

/* ------------------------------------------------------------------ trends */

/** How many days the daily chart shows. */
export const TREND_DAYS = 30;

export interface DailyPoint<T> {
  dateKey: string;
  /** Null for a day not tallied yet: drawn as a gap, never as zero. */
  figures: T | null;
  /** Today, which is still going. */
  partial: boolean;
}

/** A month's running total, day by day, beside last month's. */
export interface PaceSeries {
  thisMonthKey: MonthKey;
  lastMonthKey: MonthKey;
  /** Index 0 is the 1st. Ends at today. Null where a day is unknown. */
  thisMonth: Array<number | null>;
  /** Every day of last month. Null where a day is unknown. */
  lastMonth: Array<number | null>;
}

/**
 * This month's running total and last month's, from the two month
 * documents already read for the cards: no extra queries.
 */
function paceSeries<T>(
  todayKey: string,
  thisMonth: MonthDays<T>,
  lastMonth: MonthDays<T>,
  value: (day: T) => number,
  todayValue: number,
  monthTotal: number
): PaceSeries {
  const month = monthKeyOf(todayKey);
  const last = previousMonthKey(month);
  const today = dayOfMonth(todayKey);
  const thisValues = Array.from({ length: today }, (_, i) => {
    if (i + 1 === today) return todayValue;
    const day = thisMonth[dayKey(i + 1)];
    return day ? value(day) : null;
  });
  const lastValues = Array.from({ length: daysInMonth(last) }, (_, i) => {
    const day = lastMonth[dayKey(i + 1)];
    return day ? value(day) : null;
  });
  return {
    thisMonthKey: month,
    lastMonthKey: last,
    // Pinned to the card's figure, so the line ends where the number says.
    thisMonth: runningTotals(thisValues, monthTotal),
    lastMonth: runningTotals(lastValues),
  };
}

/**
 * The day before today, recovered from the live tail when it is the only
 * day the store lacks: the tail is yesterday plus today, and today is known
 * on its own. That is the usual state between midnight and the 07:00 job,
 * and it costs no read. A longer gap stays a gap.
 */
export function withYesterday<F extends string>(
  fields: readonly F[],
  days: MonthDays<Record<F, number>>,
  todayKey: string,
  liveFromKey: string,
  live: Record<F, number>,
  today: Record<F, number> | null
): MonthDays<Record<F, number>> {
  const yesterday = addDays(todayKey, -1);
  if (!today || liveFromKey !== yesterday || monthKeyOf(yesterday) !== monthKeyOf(todayKey)) {
    return days;
  }
  const figures = Object.fromEntries(fields.map((f) => [f, live[f] - today[f]])) as Record<F, number>;
  return { ...days, [dayKey(dayOfMonth(yesterday))]: figures };
}

export interface Comparison<T> {
  figures: T;
  /** The last date the comparison covers, `YYYY-MM-DD`: "by 27 Oct". */
  throughKey: string;
}

export interface TenantDashboardStats {
  /** The 1st of this month, `YYYY-MM-DD`: what the cards link to as `from`. */
  monthStartKey: string;
  month: TenantFlow;
  today: TenantFlow;
  /** Null until last month's days are all stored. */
  lastMonth: Comparison<TenantFlow> | null;
  activeVouchers: number;
  failedVouchers: number;
  trend: {
    /** The last 30 days, ending today. */
    daily: Array<DailyPoint<{ onlineKobo: number; cashKobo: number }>>;
    /** Revenue, online and cash together. */
    pace: PaceSeries;
  };
  /**
   * This month by location, highest revenue first. Null for a tenant with
   * fewer than two locations, where it would only repeat the cards.
   */
  byLocation: LocationShare[] | null;
  /** Setup progress - drives the dashboard's next-step action. */
  routerCount: number;
  locationCount: number;
  planCount: number;
}

export async function getTenantStats(
  tenantId: string,
  now: Date = new Date()
): Promise<TenantDashboardStats> {
  const todayKey = displayZoneDateKey(now);
  const month = monthKeyOf(todayKey);

  const [thisMonth, lastMonthDays, snapshot, [routerCount], tenantLocations, [planCount]] = await Promise.all([
    readTenantMonth(tenantId, month),
    readTenantMonth(tenantId, previousMonthKey(month)),
    tenantSnapshot(tenantId),
    db().select({ n: count() }).from(routers).where(eq(routers.tenantId, tenantId)),
    // The names for the breakdown; their number is the setup count.
    db()
      .select({ id: locations.id, name: locations.name })
      .from(locations)
      .where(eq(locations.tenantId, tenantId))
      .orderBy(desc(locations.createdAt)),
    db().select({ n: count() }).from(plans).where(eq(plans.tenantId, tenantId)),
  ]);

  const { stored, liveFromKey } = splitMonthToDate(TENANT_FLOW_FIELDS, thisMonth, todayKey);
  // The live tail grouped by location: the same two queries as the plain
  // total, and the breakdown below reuses it.
  const [tail, todayOnly] = await Promise.all([
    tenantFlowsBetween(tenantId, startOfDisplayZoneDate(liveFromKey)!, null),
    // In steady state the live window *is* today, and one query answers both.
    liveFromKey === todayKey
      ? null
      : tenantFlowBetween(tenantId, startOfDisplayZoneDate(todayKey)!, null),
  ]);
  const live = tail.total;

  const byLocation =
    tenantLocations.length > 1
      ? rankLocations(
          await monthByLocation({
            tenantId,
            month,
            days: thisMonth,
            live: { fromKey: liveFromKey, byLocation: tail.byLocation },
          }),
          tenantLocations
        )
      : null;

  const monthFigures = addFigures(TENANT_FLOW_FIELDS, stored, live);
  const todayFigures = todayOnly ?? live;
  const filled = withYesterday(TENANT_FLOW_FIELDS, thisMonth, todayKey, liveFromKey, live, todayOnly);
  const months: Record<MonthKey, MonthDays<TenantDay>> = {
    [month]: filled,
    [previousMonthKey(month)]: lastMonthDays,
  };
  const revenue = (d: TenantFlow) => d.onlineKobo + d.cashKobo;

  return {
    monthStartKey: dateKeyFor(month, 1),
    month: monthFigures,
    today: todayFigures,
    lastMonth: samePointLastMonth(TENANT_FLOW_FIELDS, lastMonthDays, todayKey),
    ...snapshot,
    trend: {
      daily: windowKeys(todayKey, TREND_DAYS).map((dateKey) => {
        const day = dateKey === todayKey ? todayFigures : storedDay(months, dateKey);
        return {
          dateKey,
          figures: day ? { onlineKobo: day.onlineKobo, cashKobo: day.cashKobo } : null,
          partial: dateKey === todayKey,
        };
      }),
      pace: paceSeries(todayKey, filled, lastMonthDays, revenue, revenue(todayFigures), revenue(monthFigures)),
    },
    byLocation,
    routerCount: routerCount.n,
    locationCount: tenantLocations.length,
    planCount: planCount.n,
  };
}

export interface PlatformOverviewStats {
  monthStartKey: string;
  /** What tenants paid the platform: sale commission, plans, addons, credits. */
  income: {
    month: PlatformIncome;
    today: PlatformIncome;
    lastMonth: Comparison<PlatformIncome> | null;
  };
  newTenantsThisMonth: number;
  totalTenants: number;
  activeTenants: number;
  suspendedTenants: number;
  pendingTenants: number;
  /** What active tenants' plans say they pay each month, not money collected. */
  mrr: number;
  activeVouchers: number;
  trend: {
    /**
     * What tenants sold, online and cash, over the 30 days ending yesterday.
     * Not today: the platform's sales are the sum of every tenant's, stored
     * by the nightly job, and adding them up live would be a query per
     * tenant on every load.
     */
    daily: Array<DailyPoint<{ salesKobo: number }>>;
    /** Income from every source together. */
    pace: PaceSeries;
  };
}

export async function getPlatformOverview(
  now: Date = new Date()
): Promise<PlatformOverviewStats> {
  const todayKey = displayZoneDateKey(now);
  const month = monthKeyOf(todayKey);
  const monthStart = startOfDisplayZoneDate(dateKeyFor(month, 1))!;
  const [thisMonth, lastMonthDays, newTenants, [t], activeVouchers] = await Promise.all([
    readPlatformMonth(month),
    readPlatformMonth(previousMonthKey(month)),
    newTenantsBetween(monthStart, null),
    tenantCounts(),
    countActiveVouchers(),
  ]);

  const { stored, liveFromKey } = splitMonthToDate(PLATFORM_INCOME_FIELDS, thisMonth, todayKey);
  const [live, todayOnly] = await Promise.all([
    platformIncomeBetween(startOfDisplayZoneDate(liveFromKey)!, null),
    liveFromKey === todayKey
      ? null
      : platformIncomeBetween(startOfDisplayZoneDate(todayKey)!, null),
  ]);

  const monthIncome = addFigures(PLATFORM_INCOME_FIELDS, stored, live);
  const todayIncome = todayOnly ?? live;
  const months: Record<MonthKey, MonthDays<PlatformDay>> = {
    [month]: thisMonth,
    [previousMonthKey(month)]: lastMonthDays,
  };
  const income = (d: PlatformIncome) =>
    PLATFORM_INCOME_FIELDS.reduce((sum, f) => sum + (Number(d[f]) || 0), 0);

  return {
    monthStartKey: dateKeyFor(month, 1),
    income: {
      month: monthIncome,
      today: todayIncome,
      lastMonth: samePointLastMonth(PLATFORM_INCOME_FIELDS, lastMonthDays, todayKey),
    },
    trend: {
      daily: windowKeys(addDays(todayKey, -1), TREND_DAYS).map((dateKey) => {
        const day = storedDay(months, dateKey);
        return {
          dateKey,
          figures: day ? { salesKobo: Number(day.salesKobo) || 0 } : null,
          partial: false,
        };
      }),
      // Yesterday's income, if the job has not stored it yet, is the live
      // tail less today; the same recovery as the tenant's, for one field.
      pace: paceSeries(
        todayKey,
        withYesterday(
          PLATFORM_INCOME_FIELDS,
          thisMonth as MonthDays<PlatformIncome>,
          todayKey,
          liveFromKey,
          live,
          todayOnly
        ),
        lastMonthDays as MonthDays<PlatformIncome>,
        income,
        income(todayIncome),
        income(monthIncome)
      ),
    },
    newTenantsThisMonth: newTenants,
    totalTenants: t.total,
    activeTenants: t.active,
    suspendedTenants: t.suspended,
    pendingTenants: t.pending,
    mrr: t.mrr,
    activeVouchers,
  };
}
