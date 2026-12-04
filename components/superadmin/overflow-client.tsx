"use client"

import * as React from "react"
import Link from "next/link"
import { Ban, Coins, ExternalLink, History, TrendingUp, Users } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/system/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/system/dialog"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/system/empty-state"
import { MeterBar } from "@/components/system/meter"
import { PageHeader } from "@/components/system/page-header"
import { MonthPicker, monthLabel, useReportMonth } from "@/components/system/report-parts"
import { StatCard } from "@/components/system/stat-card"
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card"
import { Tabs, TabsList, TabsTrigger } from "@/components/system/tabs"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn, formatDate, formatNaira } from "@/lib/utils"
import { tenantUrl } from "@/lib/tenant-url"
import type { OverflowOverview, OverflowTenantRow } from "@/lib/overflow-admin"

const PLATFORM_LABEL: Record<string, string> = {
  off: "Off",
  shadow: "Recording",
  suspended: "Suspended",
  live: "Charging",
}

const SOURCE_LABEL: Record<string, string> = {
  auto: "Started at the limit",
  notice: "Notice",
  owner: "Owner's choice",
  plan_change: "Plan change",
  signup: "Signup",
  superadmin: "Superadmin",
}

type Filter = "beyond" | "near" | "all"

/**
 * Overflow billing, per tenant, read-only (lib/overflow-admin.ts). The
 * agreement (terms, which never lapse) and where the tenant stands now
 * (active customers against their limit) are separate columns, and
 * "Charging" means both: live terms and customers past the limit today.
 * Nothing is sent from here: overflow starts for a tenant on its own, the
 * first time they are full while it is charging (lib/overflow-notice.ts).
 */
export function OverflowClient({ data }: { data: OverflowOverview }) {
  const { go, pending } = useReportMonth()
  const { rows, totals } = data
  const isCurrent = data.month === data.currentMonth
  const [filter, setFilter] = React.useState<Filter>(totals.beyondTenants > 0 ? "beyond" : "all")
  const [historyFor, setHistoryFor] = React.useState<OverflowTenantRow | null>(null)

  const shown = rows.filter((r) =>
    filter === "beyond" ? r.standing === "beyond" : filter === "near" ? r.standing === "at" || r.standing === "near" : true
  )
  const monthText = isCurrent ? `${monthLabel(data.month)} so far` : monthLabel(data.month)

  return (
    <div className={cn("flex flex-col gap-6 transition-opacity", pending && "opacity-60")}>
      <PageHeader
        title="Overflow billing"
        description={`Customers beyond a plan's customer limit. Platform switch: ${PLATFORM_LABEL[data.platform] ?? data.platform}. Sales figures are for ${monthText}; customer counts are live.`}
        action={
          <MonthPicker
            months={data.months}
            value={data.month}
            current={data.currentMonth}
            onChange={(m) => go(m, data.currentMonth)}
          />
        }
      />

      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        <StatCard
          title="Overflow commission"
          value={formatNaira(totals.overflowCommissionKobo)}
          icon={Coins}
          description={`${totals.overflowSales} ${totals.overflowSales === 1 ? "sale" : "sales"} charged, ${monthText}`}
        />
        <StatCard
          title="Recorded only"
          value={formatNaira(totals.shadowCommissionKobo)}
          icon={TrendingUp}
          description={`${totals.shadowSales} ${totals.shadowSales === 1 ? "sale" : "sales"} beyond a limit, not charged`}
        />
        <StatCard
          title="Beyond limit now"
          value={totals.beyondTenants}
          icon={Users}
          description={`${totals.chargingTenants} charging, ${totals.nearTenants} at or near their limit`}
        />
        <StatCard
          title="Turned away"
          value={totals.refusals}
          icon={Ban}
          description={`New customers a hard cap refused, ${monthText}`}
        />
      </div>

      {/* The filter sits above the card, as on every other list page; the card holds only the table. */}
      <Tabs value={filter} onValueChange={(v) => setFilter(v as Filter)}>
        <TabsList className="sm:w-fit">
          <TabsTrigger value="beyond">Beyond limit ({totals.beyondTenants})</TabsTrigger>
          <TabsTrigger value="near">At or near ({totals.nearTenants})</TabsTrigger>
          <TabsTrigger value="all">All ({rows.length})</TabsTrigger>
        </TabsList>
      </Tabs>

      <SurfaceCard>
        <SurfaceCardHeader>
          <SurfaceCardTitle>Businesses with a customer limit</SurfaceCardTitle>
          <SurfaceCardDescription>
            Terms stay once given, so a business can agree to overflow and still be within its limit. Only a
            business with live terms and customers past its limit is charging.
          </SurfaceCardDescription>
        </SurfaceCardHeader>
        <SurfaceCardContent>
          {shown.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Users />
                </EmptyMedia>
                <EmptyTitle>Nobody here</EmptyTitle>
                <EmptyDescription>
                  {filter === "beyond"
                    ? "No business has more active customers than its limit."
                    : filter === "near"
                      ? "No business is at or near its limit."
                      : "No business is on a plan with a customer limit."}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Business</TableHead>
                  <TableHead>Active customers</TableHead>
                  <TableHead>Now</TableHead>
                  <TableHead>Agreement</TableHead>
                  <TableHead>{isCurrent ? "This month" : monthLabel(data.month)}</TableHead>
                  <TableHead className="w-10" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((row) => (
                  <TableRow key={row.tenantId}>
                    <TableCell>
                      <Link
                        href={tenantUrl(row.slug, "/admin")}
                        target="_blank"
                        className="inline-flex items-center gap-1 font-medium hover:underline"
                      >
                        {row.businessName}
                        <ExternalLink className="size-3 text-muted-foreground" />
                      </Link>
                      <span className="block text-xs text-muted-foreground">{row.planName}</span>
                    </TableCell>
                    <TableCell className="min-w-40">
                      <UsageCell row={row} />
                    </TableCell>
                    <TableCell>
                      <StandingCell row={row} />
                    </TableCell>
                    <TableCell className="text-sm">
                      <AgreementCell row={row} />
                    </TableCell>
                    <TableCell className="text-xs">
                      <TallyCell row={row} />
                    </TableCell>
                    <TableCell>
                      <Button
                        tone="ghost"
                        scale="icon-sm"
                        aria-label={`Terms history for ${row.businessName}`}
                        disabled={row.termsLog.length === 0}
                        onClick={() => setHistoryFor(row)}
                      >
                        <History />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </SurfaceCardContent>
      </SurfaceCard>

      <Dialog open={historyFor !== null} onOpenChange={(open) => !open && setHistoryFor(null)}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Terms history</DialogTitle>
            <DialogDescription>
              {historyFor?.businessName}: every change to their overflow terms, newest first. Never edited.
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[60vh] overflow-y-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>When</TableHead>
                  <TableHead>Source</TableHead>
                  <TableHead>Terms</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {historyFor?.termsLog.map((entry, i) => (
                  <TableRow key={`${entry.at}-${i}`}>
                    <TableCell className="text-sm">{formatDate(new Date(entry.at))}</TableCell>
                    <TableCell className="text-sm">
                      {SOURCE_LABEL[entry.source] ?? entry.source}
                      {entry.by !== "system" && (
                        <span className="block text-xs text-muted-foreground">by {entry.by}</span>
                      )}
                    </TableCell>
                    <TableCell className="text-sm">
                      {entry.mode === "hard_cap" || entry.feePercent === null
                        ? "Hard cap"
                        : `Overflow at ${entry.feePercent}%`}
                      {entry.maxCustomers !== null && `, limit ${entry.maxCustomers}`}
                      {entry.startsAt && (
                        <span className="block text-xs text-muted-foreground">
                          From {formatDate(new Date(entry.startsAt))}
                        </span>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function UsageCell({ row }: { row: OverflowTenantRow }) {
  const critical = row.standing === "beyond" || row.standing === "at"
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span>
          {row.activeCustomers} / {row.limit}
        </span>
        {row.limit !== row.planLimit && (
          <span className="text-xs text-muted-foreground">plan now {row.planLimit}</span>
        )}
      </div>
      <MeterBar
        ratio={row.limit > 0 ? row.activeCustomers / row.limit : 1}
        critical={critical}
        aria-label={`${row.activeCustomers} of ${row.limit} active customers`}
        aria-valuenow={row.activeCustomers}
        aria-valuemax={row.limit}
      />
      {row.seatMismatch && (
        <Tooltip>
          <TooltipTrigger className="text-xs text-destructive underline decoration-dotted underline-offset-2">
            Seats: {row.seatsHeld}, expected {Math.min(row.activeCustomers, row.limit)}
          </TooltipTrigger>
          <TooltipContent className="max-w-xs">
            Seats are granted at purchase, so fewer seats than active customers is normal while the business is
            under its limit: a customer sold to beyond it gets a seat at their next purchase. This is flagged
            because seats exceed what the customers allow, or customers are at the limit with seats free. If
            it lasts, run seats:backfill -- --target production.
          </TooltipContent>
        </Tooltip>
      )}
      {row.holds > 0 && (
        <span className="block text-xs text-muted-foreground">
          {row.holds} checkout {row.holds === 1 ? "hold" : "holds"}
        </span>
      )}
    </div>
  )
}

function StandingCell({ row }: { row: OverflowTenantRow }) {
  if (row.standing === "beyond") {
    return (
      <div className="space-y-1">
        <Badge variant={row.chargingNow ? "default" : "destructive"}>
          {row.chargingNow ? "Charging" : "Beyond limit"}
        </Badge>
        <span className="block text-xs text-muted-foreground">
          {row.beyond} past the limit
          {!row.chargingNow && row.state !== "live" && `, ${row.state === "hard_cap" ? "hard cap" : "not charged"}`}
        </span>
      </div>
    )
  }
  if (row.standing === "at") return <Badge variant="outline">At limit</Badge>
  const free = row.limit - row.activeCustomers
  return (
    <div className="space-y-1">
      <Badge variant="secondary">{row.standing === "near" ? "Near limit" : "Within"}</Badge>
      <span className="block text-xs text-muted-foreground">{free} free</span>
    </div>
  )
}

function AgreementCell({ row }: { row: OverflowTenantRow }) {
  const since = row.terms?.startsAt ? `since ${formatDate(new Date(row.terms.startsAt))}` : null
  switch (row.agreement) {
    case "overflow":
      return (
        <>
          Overflow at {row.terms?.feePercent}%
          {since && <span className="block text-xs text-muted-foreground">{since}</span>}
        </>
      )
    case "hard_cap":
      return (
        <>
          Hard cap
          {since && <span className="block text-xs text-muted-foreground">chosen, terms {since}</span>}
        </>
      )
    case "pending":
      return (
        <>
          <span className="text-muted-foreground">Not started</span>
          <span className="block text-xs text-muted-foreground">Starts at its limit, {row.planRate}%</span>
        </>
      )
    default:
      return <span className="text-muted-foreground">Hard cap plan</span>
  }
}

function TallyCell({ row }: { row: OverflowTenantRow }) {
  const m = row.month
  const empty = m.overflowSales + m.shadowSales + m.refusals + m.freshSales === 0
  if (empty) return <span className="text-muted-foreground">-</span>
  return (
    <>
      {m.overflowSales > 0 && (
        <span className="block">
          {m.overflowSales} charged, {formatNaira(m.overflowCommissionKobo)}
        </span>
      )}
      {m.shadowSales > 0 && (
        <span className="block text-muted-foreground">
          {m.shadowSales} recorded, {formatNaira(m.shadowCommissionKobo)}
        </span>
      )}
      {m.refusals > 0 && <span className="block text-muted-foreground">{m.refusals} turned away</span>}
      {m.freshSales > 0 && <span className="block text-muted-foreground">{m.freshSales} bought for others</span>}
      {m.statementSentAt && (
        <span className="block text-muted-foreground">Statement sent {formatDate(new Date(m.statementSentAt))}</span>
      )}
    </>
  )
}
