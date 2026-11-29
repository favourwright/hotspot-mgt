"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { PageHeader } from "@/components/system/page-header"
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/system/dialog"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { toast } from "@/components/ui/toast"
import { auth } from "@/lib/firebase"
import { formatDate, formatNaira } from "@/lib/utils"
import type { OverflowTenantRow } from "@/lib/overflow-admin"

type Preview = {
  tenantId: string
  status: string
  shadowSummary?: string
  upgradeNote?: string
  terms?: { feePercent: number | null; maxCustomers: number | null; startsAt: string | null }
  reason?: string
}

async function authedFetch(url: string, init?: RequestInit) {
  if (!auth?.currentUser) throw new Error("Not authenticated")
  const token = await auth.currentUser.getIdToken()
  const response = await fetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  })
  const json = await response.json()
  if (!json.success) throw new Error(json.error || "Request failed")
  return json.data
}

/** The notice route's per-request cap (app/api/superadmin/overflow/notice). */
const NOTICE_BATCH = 200

const STATE_LABEL: Record<string, string> = {
  off: "Off",
  shadow: "Recording",
  suspended: "Suspended",
  hard_cap: "Hard cap",
  live: "Charging",
}

/**
 * Overflow billing, per tenant (lib/overflow-admin.ts), and the notice
 * (lib/overflow-notice.ts). Sending is always previewed first: the dialog
 * shows exactly what each tenant will be told, and only its confirm sends.
 */
export function OverflowClient({
  initial,
}: {
  initial: { platform: string; month: string; rows: OverflowTenantRow[] }
}) {
  const router = useRouter()
  const [previews, setPreviews] = useState<Preview[] | null>(null)
  const [busy, setBusy] = useState(false)
  const noticeable = initial.rows.filter((r) => r.noticeable)

  // The route takes at most NOTICE_BATCH tenants a request: larger sets go in turn.
  const inBatches = async (tenantIds: string[], dryRun: boolean): Promise<Preview[]> => {
    const results: Preview[] = []
    for (let i = 0; i < tenantIds.length; i += NOTICE_BATCH) {
      const data = await authedFetch("/api/superadmin/overflow/notice", {
        method: "POST",
        body: JSON.stringify({ tenantIds: tenantIds.slice(i, i + NOTICE_BATCH), dryRun }),
      })
      results.push(...(data.results as Preview[]))
    }
    return results
  }

  const preview = async (tenantIds: string[]) => {
    setBusy(true)
    try {
      setPreviews(await inBatches(tenantIds, true))
    } catch (error) {
      toast.add({ title: error instanceof Error ? error.message : "Preview failed", type: "error" })
    } finally {
      setBusy(false)
    }
  }

  const send = async () => {
    if (!previews) return
    const tenantIds = previews.filter((p) => p.status === "preview").map((p) => p.tenantId)
    if (tenantIds.length === 0) return
    setBusy(true)
    try {
      const sent = (await inBatches(tenantIds, false)).filter((r) => r.status === "sent").length
      toast.add({ title: `Notice sent to ${sent} ${sent === 1 ? "business" : "businesses"}`, type: "success" })
      setPreviews(null)
      router.refresh()
    } catch (error) {
      toast.add({ title: error instanceof Error ? error.message : "Sending failed", type: "error" })
    } finally {
      setBusy(false)
    }
  }

  const name = (id: string) => initial.rows.find((r) => r.tenantId === id)?.businessName ?? id

  return (
    <>
      <PageHeader
        title="Overflow billing"
        description={`Customers beyond a plan's customer limit. Platform switch: ${initial.platform}. Figures are for ${initial.month}.`}
        action={
          <Button disabled={busy || noticeable.length === 0} onClick={() => preview(noticeable.map((r) => r.tenantId))}>
            Preview notice to {noticeable.length} {noticeable.length === 1 ? "business" : "businesses"}
          </Button>
        }
      />

      <SurfaceCard>
        <SurfaceCardHeader>
          <SurfaceCardTitle>Businesses with a customer limit</SurfaceCardTitle>
          <SurfaceCardDescription>
            Seats should match active customers for anyone within their limit. A notice gives a business
            its terms and a start date 30 days away; nothing is charged before it.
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
                <TableHead />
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
                          row.terms.startsAt ? `, from ${formatDate(new Date(row.terms.startsAt))}` : ""
                        }`
                      : "Not told"}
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
                  <TableCell>
                    {row.noticeable && (
                      <Button variant="outline" size="sm" disabled={busy} onClick={() => preview([row.tenantId])}>
                        Preview notice
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </SurfaceCardContent>
      </SurfaceCard>

      <Dialog open={previews !== null} onOpenChange={(open) => !open && !busy && setPreviews(null)}>
        <DialogContent className="sm:max-w-175">
          <DialogHeader>
            <DialogTitle>What each business will be told</DialogTitle>
            <DialogDescription>
              Sending sets their terms and emails them. Nothing is charged before each start date, and they
              can choose to keep turning new customers away.
            </DialogDescription>
          </DialogHeader>
          <div className="-mx-6 no-scrollbar max-h-[60vh] space-y-4 overflow-y-auto px-6 text-sm">
            {previews?.map((p) => (
              <div key={p.tenantId} className="space-y-1">
                <p className="font-medium">{name(p.tenantId)}</p>
                {p.status === "preview" ? (
                  <>
                    <p className="text-xs text-muted-foreground">
                      {p.terms?.feePercent}% beyond {p.terms?.maxCustomers} customers, from{" "}
                      {p.terms?.startsAt ? formatDate(new Date(p.terms.startsAt)) : "?"}
                    </p>
                    <p className="text-xs">{p.shadowSummary}</p>
                    <p className="text-xs">{p.upgradeNote}</p>
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground">Not sent: {p.reason ?? p.status}</p>
                )}
              </div>
            ))}
          </div>
          <DialogFooter className="flex flex-row">
            <Button variant="outline" className="flex-1" disabled={busy} onClick={() => setPreviews(null)}>
              Never mind
            </Button>
            <Button
              className="flex-1"
              disabled={busy || !previews?.some((p) => p.status === "preview")}
              onClick={send}
            >
              {busy ? "Sending..." : "Send notice"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
