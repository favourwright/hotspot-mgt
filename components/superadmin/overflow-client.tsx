"use client"

import { Badge } from "@/components/ui/badge"
import { PageHeader } from "@/components/system/page-header"
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { formatDate, formatNaira } from "@/lib/utils"
import type { OverflowTenantRow } from "@/lib/overflow-admin"

const STATE_LABEL: Record<string, string> = {
  off: "Off",
  shadow: "Recording",
  suspended: "Suspended",
  hard_cap: "Hard cap",
  live: "Charging",
}

/**
 * Overflow billing, per tenant, read-only (lib/overflow-admin.ts): who is
 * being charged, their terms, seats against active customers, and this
 * month's tally. Nothing is sent from here: overflow starts for a tenant on
 * its own, the first time they are full while it is charging
 * (lib/overflow-notice.ts), and the tenant is emailed then. What a dispute
 * or a "why was I charged" needs first.
 */
export function OverflowClient({
  initial,
}: {
  initial: { platform: string; month: string; rows: OverflowTenantRow[] }
}) {
  return (
    <>
      <PageHeader
        title="Overflow billing"
        description={`Customers beyond a plan's customer limit. Platform switch: ${STATE_LABEL[initial.platform] ?? initial.platform}. Figures are for ${initial.month}.`}
      />

      <SurfaceCard>
        <SurfaceCardHeader>
          <SurfaceCardTitle>Businesses with a customer limit</SurfaceCardTitle>
          <SurfaceCardDescription>
            Overflow starts for a business by itself, the first time it is full while overflow billing is
            charging, and the owner is emailed then. Seats should match active customers for anyone within
            their limit.
          </SurfaceCardDescription>
        </SurfaceCardHeader>
        <SurfaceCardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Business</TableHead>
                <TableHead>Plan</TableHead>
                <TableHead>Seats / active / limit</TableHead>
                <TableHead>State</TableHead>
                <TableHead>Terms</TableHead>
                <TableHead>This month</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {initial.rows.map((row) => (
                <TableRow key={row.tenantId}>
                  <TableCell className="font-medium">{row.businessName}</TableCell>
                  <TableCell className="text-sm">
                    {row.planName}
                    <span className="block text-xs text-muted-foreground">
                      {row.planRate === null ? "Hard cap plan" : `Overflow fee ${row.planRate}%`}
                    </span>
                  </TableCell>
                  <TableCell className="text-sm">
                    {row.seatsTaken} / {row.activeCustomers} / {row.limit}
                  </TableCell>
                  <TableCell>
                    <Badge variant={row.state === "live" ? "default" : "secondary"}>{STATE_LABEL[row.state] ?? row.state}</Badge>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {row.terms
                      ? `${row.terms.mode === "hard_cap" ? "Chose hard cap" : `${row.terms.feePercent ?? "?"}%`}${
                          row.terms.startsAt ? `, since ${formatDate(new Date(row.terms.startsAt))}` : ""
                        }`
                      : row.noticeable
                        ? "Starts at its limit"
                        : "None"}
                  </TableCell>
                  <TableCell className="text-xs">
                    {row.month.overflowSales > 0 && (
                      <span className="block">
                        {row.month.overflowSales} charged, {formatNaira(row.month.overflowCommissionKobo)}
                      </span>
                    )}
                    {row.month.shadowSales > 0 && (
                      <span className="block text-muted-foreground">
                        {row.month.shadowSales} recorded, {formatNaira(row.month.shadowCommissionKobo)}
                      </span>
                    )}
                    {row.month.refusals > 0 && (
                      <span className="block text-muted-foreground">{row.month.refusals} turned away</span>
                    )}
                    {row.month.freshSales > 0 && (
                      <span className="block text-muted-foreground">{row.month.freshSales} bought for others</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </SurfaceCardContent>
      </SurfaceCard>
    </>
  )
}
