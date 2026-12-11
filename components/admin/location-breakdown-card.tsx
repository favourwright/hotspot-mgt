"use client";

import Link from "next/link";
import { ChevronRight } from "lucide-react";

import { formatNaira } from "@/lib/utils";
import type { LocationShare } from "@/lib/location-breakdown";
import { tenantBasePath } from "@/lib/tenant-url";
import { useAdminStats } from "@/hooks/use-stats";
import type { AdminStats } from "@/services/admin-service";
import { ReportCard } from "@/components/system/report-parts";

/**
 * A month's revenue by location, highest first: which site earns what.
 *
 * One measure ranked across places, so every bar is one hue and its length
 * is the location's share of the month; the amount, vouchers and share are
 * printed beside it, so nothing is read from colour alone. Each name opens
 * Transactions filtered to that location over the same dates, the list
 * behind the figure. A deleted location keeps its row while it has sales in
 * the month, without a link: the filter cannot select it.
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
  const revenue = (r: LocationShare) => r.flow.onlineKobo + r.flow.cashKobo;
  const total = rows.reduce((sum, r) => sum + revenue(r), 0);
  const base = tenantBasePath(tenantSlug);
  const range = `&from=${from}${to ? `&to=${to}` : ""}`;

  return (
    <ReportCard title="By location" description={description} className={className}>
      <ul className="flex flex-col gap-4">
        {rows.map((row) => {
          const amount = revenue(row);
          const share = total > 0 ? amount / total : 0;
          const name = (
            <span className="flex min-w-0 items-center gap-1 font-medium">
              <span className="truncate">{row.name}</span>
              {!row.removed && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
            </span>
          );
          return (
            <li key={row.locationId} className="flex flex-col gap-1.5">
              <div className="flex items-baseline justify-between gap-3 text-sm">
                {row.removed ? (
                  <span className="text-muted-foreground">{name}</span>
                ) : (
                  <Link
                    href={`${base}/admin/transactions?location=${encodeURIComponent(row.locationId)}${range}`}
                    className="min-w-0 hover:underline"
                  >
                    {name}
                  </Link>
                )}
                <span className="shrink-0 tabular-nums">
                  {formatNaira(amount)}
                  <span className="ml-2 inline-block w-10 text-right text-muted-foreground">
                    {total > 0 ? `${Math.round(share * 100)}%` : "-"}
                  </span>
                </span>
              </div>
              <div
                role="img"
                aria-label={`${row.name}: ${Math.round(share * 100)}% of revenue`}
                className="h-2 w-full overflow-hidden rounded-[4px] bg-(--inset-bg)"
              >
                {amount > 0 && (
                  <div
                    className="h-full min-w-1 rounded-[4px]"
                    style={{ width: `${share * 100}%`, background: "var(--series-1)" }}
                  />
                )}
              </div>
              <span className="text-xs text-muted-foreground">
                {row.flow.vouchersSold.toLocaleString()} voucher{row.flow.vouchersSold === 1 ? "" : "s"}
                {row.flow.cashKobo > 0 && `, ${formatNaira(row.flow.cashKobo)} in cash`}
              </span>
            </li>
          );
        })}
      </ul>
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
