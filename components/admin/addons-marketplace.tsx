"use client"

import { useState } from "react"
import Link from "next/link"
import {
  ChevronRight,
  Code,
  MonitorSmartphone,
  Puzzle,
  Ticket,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react"

import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card"
import { PageHeader } from "@/components/system/page-header"
import { Button } from "@/components/system/button"
import { MeterBar, MeterOpenTrack } from "@/components/system/meter"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { leaveForCheckout } from "@/lib/checkout-return"
import { RENEW_WINDOW_MS } from "@/lib/billing-periods"
import { tenantHref } from "@/lib/tenant-url"
import { cn, formatNaira } from "@/lib/utils"

export interface MarketplaceAddon {
  key: string
  name: string
  description: string
  pricingModel: "free" | "one_time" | "subscription"
  amount: number
  billingInterval: "monthly" | "yearly"
  entitled: boolean
  reason: string
  endsAt: string | null
  /** False once withdrawn from sale; a holder still sees it, without a button. */
  purchasable: boolean
}

/** Voucher generation's quota this cycle, shown on its tile when held. */
export interface GenerationUsage {
  /** Per cycle; null is unlimited. */
  allowance: number | null
  usedThisCycle: number
  credits: number
  /** Allowance left plus credits; null is unlimited. */
  available: number | null
}

interface AddonsMarketplaceProps {
  tenantSlug: string
  addons: MarketplaceAddon[]
  generationUsage: GenerationUsage | null
}

/** Per-key look and the page a held addon is used from. Unknown keys fall back. */
const ADDON_UI: Record<string, { icon: LucideIcon; path: string; open: string }> = {
  "captive-portal": { icon: MonitorSmartphone, path: "/admin/locations", open: "Manage portal" },
  "api-access": { icon: Code, path: "/admin/api-keys", open: "Open developer tools" },
  "voucher-generation": { icon: Ticket, path: "/admin/generate", open: "Generate vouchers" },
}

/**
 * Whether there is something to pay for: not had yet, lapsed, in its grace window, or a
 * paid period in its last week (the same window the server allows: lib/billing-periods.ts).
 */
function canPay(addon: MarketplaceAddon): boolean {
  if (!addon.entitled) return true
  if (addon.pricingModel !== "subscription") return false
  if (addon.reason === "in-grace") return true
  if (addon.reason !== "purchased" || !addon.endsAt) return false
  return new Date(addon.endsAt).getTime() - Date.now() <= RENEW_WINDOW_MS
}

function showsBuyButton(addon: MarketplaceAddon): boolean {
  return addon.purchasable && addon.pricingModel !== "free" && canPay(addon)
}

function intervalLabel(addon: MarketplaceAddon): string {
  return addon.billingInterval === "yearly" ? "year" : "month"
}

function priceLabel(addon: MarketplaceAddon): string {
  if (addon.pricingModel === "free") return "Free"
  if (addon.pricingModel === "one_time") return `${formatNaira(addon.amount)} once`
  return `${formatNaira(addon.amount)} / ${intervalLabel(addon)}`
}

function longDate(iso: string, withYear = true): string {
  return new Date(iso).toLocaleDateString(undefined, {
    day: "numeric",
    month: "long",
    ...(withYear ? { year: "numeric" } : {}),
  })
}

/** The two facts a held addon's tile states, in place of a price to pay. */
function heldFacts(addon: MarketplaceAddon): [string, string][] {
  if (addon.reason === "included-in-plan") {
    return [
      ["Comes with", "Your plan"],
      ["Worth", priceLabel(addon)],
    ]
  }
  if (addon.pricingModel === "free") return [["Price", "Free"], ["Expires", "Never"]]
  if (addon.pricingModel === "one_time") {
    return [
      ["Paid", priceLabel(addon)],
      ["Expires", "Never"],
    ]
  }
  return [
    ["Price", priceLabel(addon)],
    ["Paid until", addon.endsAt ? longDate(addon.endsAt) : "No end date"],
  ]
}

function StatusBadge({ addon }: { addon: MarketplaceAddon }) {
  const grace = addon.reason === "in-grace"
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-(--inset-bg) px-2.5 py-1 text-xs font-medium">
      <span
        aria-hidden
        className={cn("size-1.5 rounded-full", grace ? "bg-amber-500" : "bg-emerald-600")}
      />
      {grace ? "Ending" : addon.reason === "included-in-plan" ? "In your plan" : "Active"}
    </span>
  )
}

function UsageBlock({ usage }: { usage: GenerationUsage }) {
  const unlimited = usage.allowance === null
  const allowance = usage.allowance ?? 0
  const left = Math.max(0, allowance - usage.usedThisCycle)
  return (
    <div className="rounded-2xl bg-raised p-3">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="text-muted-foreground">This cycle</span>
        <span className="font-medium">
          {unlimited
            ? `${usage.usedThisCycle.toLocaleString()} generated, unlimited`
            : `${left.toLocaleString()} of ${allowance.toLocaleString()} left`}
        </span>
      </div>
      {unlimited ? (
        <MeterOpenTrack className="mt-2.5" />
      ) : (
        <MeterBar
          className="mt-2.5"
          ratio={allowance > 0 ? usage.usedThisCycle / allowance : 1}
          critical={allowance > 0 && left / allowance <= 0.1}
          aria-label="Vouchers generated this cycle"
          aria-valuenow={usage.usedThisCycle}
          aria-valuemax={allowance}
        />
      )}
      {usage.credits > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">
          Plus {usage.credits.toLocaleString()} top-up credits
        </p>
      )}
    </div>
  )
}

export function AddonsMarketplace({ tenantSlug, addons, generationUsage }: AddonsMarketplaceProps) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState("")

  // The one thing left to buy is the page's single inverted card. With two or
  // more it would no longer be one, so none is.
  const forSale = addons.filter((a) => !a.entitled && showsBuyButton(a))
  const heroKey = forSale.length === 1 ? forSale[0].key : null

  async function buy(addon: MarketplaceAddon) {
    setBusy(addon.key)
    setError("")
    try {
      // The amount comes from the server, never from this component, and the payment is
      // applied from the server's own record of it (lib/billing-charges.ts).
      const prepared = await fetch(`/api/admin/addons/${addon.key}/checkout`, {
        method: "POST",
      }).then((r) => r.json())
      if (!prepared.success) {
        setError(prepared.error || "Could not start checkout.")
        setBusy(null)
        return
      }
      // Monnify's checkout, full screen; it comes back to this tenant's /payment-return,
      // which applies the payment and returns here. `busy` stays on: the page is leaving.
      leaveForCheckout(prepared.data.checkoutUrl, prepared.data.reference, { kind: "billing", back: "addons" })
    } catch {
      setError("Could not start checkout. Please try again.")
      setBusy(null)
    }
  }

  return (
    <>
      <PageHeader
        title="Addons"
        description="Extra features for your account. These are billed separately from your plan."
      />

      {error && (
        <Alert variant="destructive" className="mb-4">
          <TriangleAlert className="size-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {addons.map((addon) => {
          const ui = ADDON_UI[addon.key]
          const Icon = ui?.icon ?? Puzzle
          const hero = addon.key === heroKey
          const payable = showsBuyButton(addon)
          const usage = addon.key === "voucher-generation" ? generationUsage : null

          return (
            <SurfaceCard key={addon.key} tone={hero ? "inverted" : "raised"} className="flex flex-col">
              <SurfaceCardHeader className="gap-3 pt-3">
                <div className="flex items-start justify-between gap-3">
                  <span className="grid size-10 place-items-center rounded-2xl bg-(--inset-bg)">
                    <Icon className="size-5" />
                  </span>
                  {addon.entitled && <StatusBadge addon={addon} />}
                </div>
                <div>
                  <SurfaceCardTitle>{addon.name}</SurfaceCardTitle>
                  <SurfaceCardDescription className="mt-1">{addon.description}</SurfaceCardDescription>
                </div>
              </SurfaceCardHeader>

              <SurfaceCardContent className="mt-auto space-y-3">
                {addon.reason === "in-grace" && addon.endsAt && (
                  // Said plainly and early. Finding out that a feature has
                  // stopped is a far worse way to learn a payment failed.
                  <Alert variant="destructive">
                    <TriangleAlert className="size-4" />
                    <AlertDescription>
                      The period you paid for has ended. It keeps working until{" "}
                      {longDate(addon.endsAt, false)}, then stops. Renew it to keep it.
                    </AlertDescription>
                  </Alert>
                )}

                {addon.entitled ? (
                  usage ? (
                    <UsageBlock usage={usage} />
                  ) : (
                    <div className="grid grid-cols-2 gap-2">
                      {heldFacts(addon).map(([label, value]) => (
                        <div key={label} className="rounded-2xl bg-raised px-3 py-2.5">
                          <div className="text-xs text-muted-foreground">{label}</div>
                          <div className="text-sm font-medium">{value}</div>
                        </div>
                      ))}
                    </div>
                  )
                ) : (
                  <div className="text-xl font-medium tracking-tight">
                    {addon.pricingModel === "subscription" ? (
                      <>
                        {formatNaira(addon.amount)}{" "}
                        <span className="text-sm font-normal text-muted-foreground">
                          / {intervalLabel(addon)}
                        </span>
                      </>
                    ) : addon.pricingModel === "one_time" ? (
                      <>
                        {formatNaira(addon.amount)}{" "}
                        <span className="text-sm font-normal text-muted-foreground">once</span>
                      </>
                    ) : (
                      "Free"
                    )}
                  </div>
                )}

                {addon.entitled &&
                  addon.pricingModel === "subscription" &&
                  addon.reason === "purchased" &&
                  addon.endsAt && (
                    <p className="text-xs text-muted-foreground">
                      Nothing is charged automatically: renew it in the last week.
                    </p>
                  )}

                {(payable || (addon.entitled && ui)) && (
                  <div className="flex flex-wrap items-center gap-2">
                    {payable && (
                      <Button
                        tone={hero ? "raised" : "action"}
                        className={cn(!addon.entitled && "w-full")}
                        onClick={() => buy(addon)}
                        disabled={busy === addon.key}
                      >
                        {busy === addon.key
                          ? "Opening payment..."
                          : addon.entitled
                            ? "Renew"
                            : addon.reason === "lapsed" || addon.reason === "cancelled"
                              ? "Reactivate"
                              : `Get ${addon.name}`}
                      </Button>
                    )}
                    {addon.entitled && ui && (
                      <Link
                        href={tenantHref(tenantSlug, ui.path)}
                        className="inline-flex h-9 items-center gap-1.5 rounded-full bg-raised px-4 text-sm text-muted-foreground transition-colors hover:bg-foreground hover:text-background"
                      >
                        {ui.open}
                        <ChevronRight className="size-3.5" />
                      </Link>
                    )}
                  </div>
                )}
              </SurfaceCardContent>
            </SurfaceCard>
          )
        })}

        {addons.length === 0 && (
          <SurfaceCard className="sm:col-span-2 lg:col-span-3">
            <SurfaceCardHeader>
              <SurfaceCardTitle>Nothing available yet</SurfaceCardTitle>
              <SurfaceCardDescription>
                There are no addons on offer at the moment.
              </SurfaceCardDescription>
            </SurfaceCardHeader>
          </SurfaceCard>
        )}
      </div>
    </>
  )
}
