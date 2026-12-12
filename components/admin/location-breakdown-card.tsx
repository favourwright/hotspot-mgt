"use client";

import { useRouter } from "next/navigation";

import { formatNaira } from "@/lib/utils";
import type { LocationShare } from "@/lib/location-breakdown";
import { tenantBasePath } from "@/lib/tenant-url";
import { useAdminStats } from "@/hooks/use-stats";
import type { AdminStats } from "@/services/admin-service";
import { MixBar, ReportCard, type MixPart } from "@/components/system/report-parts";

/**
 * The series colours in their fixed order, with the ink each takes; the
 * muted one last, for a fifth location or the rest folded together.
 */
const COLOURS: Array<Pick<MixPart, "color" | "ink">> = [
  { color: "var(--series-1)", ink: "light" },
  { color: "var(--series-2)", ink: "light" },
  { color: "var(--series-3)", ink: "dark" },
  { color: "var(--series-4)", ink: "dark" },
];
const MUTED: Pick<MixPart, "color" | "ink"> = { color: "var(--series-muted)", ink: "theme" };

/**
 * A month's revenue by location, highest first: which site earns what.
 *
 * One split bar, as the superadmin's Business activation card: each part is
 * a location's share of the month. There are four series colours, so past
 * four locations the rest share one muted "other" part. Each location's row
 * opens Transactions filtered to that location over the same dates, the
 * list behind the figure. A deleted location keeps its part while it has
 * sales in the month, without a link: the filter cannot select it.
 *
 * Built in lib/location-breakdown.ts; only passed for a tenant with two or
 * more locations.
 */
export function LocationBreakdownCard({
  rows,
  tenantSlug,
  from,
  to,
  description,
  className,
}: {
  rows: LocationShare[];
  tenantSlug: string;
  /** The month's first day, `YYYY-MM-DD`, for the Transactions link. */
  from: string;
  /** Its last day; left out for the month in progress. */
  to?: string;
  description: string;
  className?: string;
}) {
  const router = useRouter();
  const revenue = (r: LocationShare) => r.flow.onlineKobo + r.flow.cashKobo;
  const base = tenantBasePath(tenantSlug);
  const range = `&from=${from}${to ? `&to=${to}` : ""}`;

  // Five or fewer each get a part; more keep the top four and fold the rest.
  const named = rows.length <= COLOURS.length + 1 ? rows : rows.slice(0, COLOURS.length);
  const rest = rows.slice(named.length);

  const parts: MixPart[] = named.map((row, i) => ({
    key: row.locationId,
    label: row.removed ? `${row.name} (deleted)` : row.name,
    value: revenue(row),
    ...(COLOURS[i] ?? MUTED),
    ...(row.removed
      ? {}
      : {
          onSelect: () =>
            router.push(
              `${base}/admin/transactions?location=${encodeURIComponent(row.locationId)}${range}`
            ),
          selectLabel: `Show ${row.name}'s transactions`,
        }),
  }));
  if (rest.length > 0) {
    parts.push({
      key: "other",
      label: `${rest.length} other locations`,
      value: rest.reduce((sum, r) => sum + revenue(r), 0),
      ...MUTED,
    });
  }

  return (
    <ReportCard title="By location" description={description} className={className}>
      <MixBar format={formatNaira} parts={parts} />
    </ReportCard>
  );
}

/** The dashboard's copy, refreshed with the cards beside it. */
export function DashboardLocationBreakdown({
  stats: initialStats,
  tenantSlug,
}: {
  stats: AdminStats;
  tenantSlug: string;
}) {
  const { data: stats = initialStats } = useAdminStats(initialStats);
  if (!stats.byLocation) return null;
  return (
    <LocationBreakdownCard
      rows={stats.byLocation}
      tenantSlug={tenantSlug}
      from={stats.monthStartKey}
      description="Revenue this month, by where it was sold"
    />
  );
}
