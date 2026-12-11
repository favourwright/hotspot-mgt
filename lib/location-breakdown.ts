/**
 * A month's sales split by location: the "By location" card on the tenant
 * dashboard and on Reports. Each row links to Transactions filtered to that
 * location (components/admin/location-picker.tsx), which is the list behind
 * the figure.
 *
 * Read the way the month's totals are read (lib/dashboard-stats.ts): the
 * stored days' `byLocation` (lib/stats-rollup.ts) plus the live tail the
 * caller has already counted, so the rows add up to the card beside them.
 * Days stored before the breakdown existed have no `byLocation`; if any of a
 * month's days with sales is one of them, the whole month is counted live
 * instead, so a half-known month never shows as a lopsided split. Running
 * `npm run stats:backfill` over those months removes the fallback.
 */
import { dateKeyFor, dayKey, dayOfMonth, daysInMonth, type MonthDays, type MonthKey } from "@/lib/stats-period";
import {
  TENANT_FLOW_FIELDS,
  dayBounds,
  tenantFlowsBetween,
  type LocationFlows,
  type TenantDay,
  type TenantFlow,
} from "@/lib/stats-rollup";

export interface LocationShare {
  locationId: string;
  name: string;
  /** Sales recorded against a location that has since been deleted. */
  removed: boolean;
  flow: TenantFlow;
}

const zero = (): TenantFlow => ({ onlineKobo: 0, cashKobo: 0, vouchersSold: 0 });

export function addLocationFlows(...parts: Array<LocationFlows | undefined>): LocationFlows {
  const out: LocationFlows = {};
  for (const part of parts) {
    for (const [id, flow] of Object.entries(part ?? {})) {
      const into = (out[id] ??= zero());
      for (const f of TENANT_FLOW_FIELDS) into[f] += Number(flow[f]) || 0;
    }
  }
  return out;
}

/**
 * The stored days' breakdown added up, or null when a day that sold
 * anything has none (stored before the breakdown existed). A day with no
 * sales needs none: it adds nothing either way.
 */
export function sumStoredLocations(days: Array<TenantDay | undefined>): LocationFlows | null {
  const parts: LocationFlows[] = [];
  for (const day of days) {
    if (!day) continue;
    if (day.byLocation) parts.push(day.byLocation);
    else if (TENANT_FLOW_FIELDS.some((f) => (Number(day[f]) || 0) > 0)) return null;
  }
  return addLocationFlows(...parts);
}

/**
 * One month's breakdown. For the current month pass `live`: where the
 * stored days stop and that tail's breakdown, which the caller counted
 * alongside its totals, so this adds no query in the usual case.
 */
export async function monthByLocation(params: {
  tenantId: string;
  month: MonthKey;
  days: MonthDays<TenantDay>;
  live?: { fromKey: string; byLocation: LocationFlows };
}): Promise<LocationFlows> {
  const { tenantId, month, days, live } = params;
  const monthStart = dayBounds(dateKeyFor(month, 1)).start;

  if (live) {
    const storedThrough = dayOfMonth(live.fromKey) - 1;
    const stored = sumStoredLocations(
      Array.from({ length: storedThrough }, (_, i) => days[dayKey(i + 1)])
    );
    if (stored) return addLocationFlows(stored, live.byLocation);
    return (await tenantFlowsBetween(tenantId, monthStart, null)).byLocation;
  }

  const stored = sumStoredLocations(Object.values(days));
  if (stored) return stored;
  const monthEnd = dayBounds(dateKeyFor(month, daysInMonth(month))).end;
  return (await tenantFlowsBetween(tenantId, monthStart, monthEnd)).byLocation;
}

const revenueOf = (f: TenantFlow) => f.onlineKobo + f.cashKobo;

/**
 * Every location the tenant has, with its figures (zero where it sold
 * nothing, which is worth seeing), plus any deleted location that still has
 * sales this month. Highest revenue first.
 */
export function rankLocations(
  flows: LocationFlows,
  locations: ReadonlyArray<{ id: string; name: string }>
): LocationShare[] {
  const known = new Set(locations.map((l) => l.id));
  const rows: LocationShare[] = locations.map((l) => ({
    locationId: l.id,
    name: l.name,
    removed: false,
    flow: flows[l.id] ?? zero(),
  }));
  for (const [id, flow] of Object.entries(flows)) {
    if (!known.has(id)) rows.push({ locationId: id, name: "Removed location", removed: true, flow });
  }
  return rows.sort(
    (a, b) =>
      revenueOf(b.flow) - revenueOf(a.flow) ||
      b.flow.vouchersSold - a.flow.vouchersSold ||
      a.name.localeCompare(b.name)
  );
}
