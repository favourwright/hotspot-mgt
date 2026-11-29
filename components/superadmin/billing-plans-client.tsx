"use client"

import { useCallback, useState } from "react"
import { Addon, BillingPlan } from "@/types/schemas"
import { PLAN_CARD_LIMITS, allowanceNoun, type PlanCardLimitKey } from "@/lib/plan-limit-catalog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/system/button"
import {
  SurfaceCard,
  SurfaceCardAction,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/system/empty-state"
import { PageHeader } from "@/components/system/page-header"
import {
  Table,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/system/dropdown-menu"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/system/alert-dialog"
import { toast } from "@/components/ui/toast"
import {
  Infinity,
  MapPin,
  MoreHorizontal,
  Plus,
  Router,
  Tags,
  Users,
} from "lucide-react"
import { auth } from "@/lib/firebase"
import { apiClient } from "@/lib/api-client"
import { applyDisplayOrder, sortByDisplayOrder } from "@/lib/display-order"
import { useOrderSave } from "@/hooks/use-order-save"
import {
  SortableHeadCell,
  SortableSpacerCell,
  SortableTableBody,
  SortableTableRow,
} from "@/components/system/sortable-table"
import { OrderSaveStatus } from "@/components/system/order-save-status"
import { BillingPlanDialog } from "@/components/superadmin/billing-plan-dialog"

interface BillingPlansClientProps {
  initialPlans: BillingPlan[]
  /** The addon catalog, so a plan can bundle one. */
  addons: Pick<Addon, "key" | "name" | "pricingModel">[]
}

function formatNaira(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString()}`
}

function pricingSummary(plan: BillingPlan): string {
  switch (plan.billingModel) {
    case "free":
      return "Free"
    case "flat":
      return `${formatNaira(plan.monthlyFee)}/${plan.billingInterval === "yearly" ? "yr" : "mo"}`
    case "usage":
      return `${plan.platformFeePercent}% per sale`
    case "hybrid":
      return `${formatNaira(plan.monthlyFee)}/${plan.billingInterval === "yearly" ? "yr" : "mo"} + ${plan.platformFeePercent}%`
    case "custom":
      return "Contact us"
    default:
      return "-"
  }
}

/**
 * Each limit as an icon-led fact rather than a dot-joined string -- the
 * icon carries the category, so the label only has to carry the number,
 * and "unlimited" becomes a glyph instead of a bare ∞ character.
 */
const LIMIT_ICONS: Record<PlanCardLimitKey, typeof MapPin> = {
  maxLocations: MapPin,
  maxRouters: Router,
  maxCustomers: Users,
}

function LimitsSummary({ plan }: { plan: BillingPlan }) {
  const limits = PLAN_CARD_LIMITS.map((key) => ({
    icon: LIMIT_ICONS[key],
    value: plan.limits[key],
    noun: allowanceNoun(key, plan.limits[key]),
  }))

  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
      {limits.map(({ icon: Icon, value, noun }) => (
        <span key={noun} className="inline-flex items-center gap-1.5">
          <Icon className="size-3.5 shrink-0 text-muted-foreground" />
          {value ? (
            <>
              {value} {noun}
            </>
          ) : (
            <>
              <Infinity className="size-3.5 shrink-0" aria-label="Unlimited" />
              {noun}
            </>
          )}
        </span>
      ))}
    </span>
  )
}

export function BillingPlansClient({
  initialPlans,
  addons,
}: BillingPlansClientProps) {
  const [plans, setPlans] = useState(initialPlans)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [dialogMode, setDialogMode] = useState<"create" | "edit">("create")
  const [editingPlan, setEditingPlan] = useState<BillingPlan | null>(null)
  // Bumped on every open, so the dialog mounts fresh and starts from the
  // plan being edited (or a blank form) rather than whatever was typed last.
  const [dialogSession, setDialogSession] = useState(0)
  const [deleteTarget, setDeleteTarget] = useState<BillingPlan | null>(null)
  const [loadingId, setLoadingId] = useState<string | null>(null)

  // Active plans in the order businesses see them, then the archived ones,
  // which hold no place in it (types/schemas.ts, BillingPlanSchema.sortOrder).
  const byName = (a: BillingPlan, b: BillingPlan) => a.name.localeCompare(b.name)
  const ordered = sortByDisplayOrder(plans.filter((p) => p.active), byName)
  const archived = sortByDisplayOrder(plans.filter((p) => !p.active), byName)
  const orderedIds = ordered.map((p) => p.id)

  const applyOrder = useCallback(
    (ids: string[]) => setPlans((prev) => applyDisplayOrder(prev, ids)),
    []
  )
  const saveOrder = useCallback(
    (ids: string[]) => apiClient.put("/api/superadmin/billing-plans/order", { ids }),
    []
  )
  const refetchPlans = useCallback(async () => {
    try {
      const response: { data: BillingPlan[] } = await apiClient.get(
        "/api/superadmin/billing-plans"
      )
      setPlans(response.data)
    } catch {
      // The error toast already told them to refresh.
    }
  }, [])
  const order = useOrderSave({
    apply: applyOrder,
    save: saveOrder,
    onStale: refetchPlans,
  })

  const handleCreate = () => {
    setDialogMode("create")
    setEditingPlan(null)
    setDialogSession((n) => n + 1)
    setDialogOpen(true)
  }

  const handleEdit = (plan: BillingPlan) => {
    setDialogMode("edit")
    setEditingPlan(plan)
    setDialogSession((n) => n + 1)
    setDialogOpen(true)
  }

  const handleSaved = (plan: BillingPlan) => {
    setPlans((prev) => {
      const exists = prev.some((p) => p.id === plan.id)
      return exists
        ? prev.map((p) => (p.id === plan.id ? plan : p))
        : [...prev, plan]
    })
    toast.add({
      title:
        dialogMode === "create"
          ? "Billing plan created"
          : "Billing plan updated",
      type: "success",
    })
  }

  const handleRestore = async (plan: BillingPlan) => {
    setLoadingId(plan.id)
    try {
      if (!auth?.currentUser) throw new Error("Not authenticated")
      const token = await auth.currentUser.getIdToken()
      const response = await fetch(
        `/api/superadmin/billing-plans/${plan.id}/restore`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        }
      )
      const data = await response.json()
      if (!data.success) throw new Error(data.error)

      setPlans((prev) => prev.map((p) => (p.id === plan.id ? data.data : p)))
      toast.add({ title: "Billing plan restored", type: "success" })
    } catch (err) {
      toast.add({
        title: "Failed to restore plan",
        description: err instanceof Error ? err.message : "Unknown error",
        type: "error",
      })
    } finally {
      setLoadingId(null)
    }
  }

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return
    const plan = deleteTarget
    setLoadingId(plan.id)
    try {
      if (!auth?.currentUser) throw new Error("Not authenticated")
      const token = await auth.currentUser.getIdToken()
      const response = await fetch(`/api/superadmin/billing-plans/${plan.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      })
      const data = await response.json()
      if (!data.success) throw new Error(data.error)

      if (data.data?.hardDeleted) {
        setPlans((prev) => prev.filter((p) => p.id !== plan.id))
        toast.add({ title: "Billing plan deleted", type: "success" })
      } else {
        setPlans((prev) =>
          prev.map((p) =>
            p.id === plan.id
              ? { ...p, active: false, archivedAt: new Date() }
              : p
          )
        )
        const n = data.data?.tenantCount ?? 0
        toast.add({
          title: "Billing plan archived instead of deleted",
          description: `${n} tenant${n === 1 ? " is" : "s are"} still on this plan, so it was archived (hidden from new signups) rather than permanently removed.`,
          type: "success",
        })
      }
    } catch (err) {
      toast.add({
        title: "Failed to delete plan",
        description: err instanceof Error ? err.message : "Unknown error",
        type: "error",
      })
    } finally {
      setLoadingId(null)
      setDeleteTarget(null)
    }
  }

  // One row's cells, shared by the ordered rows and the archived ones below.
  const planCells = (plan: BillingPlan) => (
    <>
      <TableCell className="font-medium">
        {plan.name}
        {plan.badge && (
          <Badge variant="secondary" className="ml-2 text-xs">
            {plan.badge}
          </Badge>
        )}
      </TableCell>
      <TableCell className="text-sm text-muted-foreground capitalize">
        {plan.billingModel}
      </TableCell>
      <TableCell className="text-sm">
        {pricingSummary(plan)}
      </TableCell>
      <TableCell className="text-xs text-muted-foreground">
        <LimitsSummary plan={plan} />
      </TableCell>
      <TableCell>
        <Badge variant={plan.active ? "default" : "secondary"}>
          {plan.active ? "Active" : "Archived"}
        </Badge>
      </TableCell>
      <TableCell className="text-right">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                className="size-8"
                disabled={loadingId === plan.id}
              >
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            }
          />
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => handleEdit(plan)}>
              Edit
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {plan.active ? (
              <DropdownMenuItem
                variant="destructive"
                onClick={() => setDeleteTarget(plan)}
              >
                Delete
              </DropdownMenuItem>
            ) : (
              <>
                <DropdownMenuItem
                  onClick={() => handleRestore(plan)}
                >
                  Restore
                </DropdownMenuItem>
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => setDeleteTarget(plan)}
                >
                  Delete Permanently
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </TableCell>
    </>
  )

  return (
    <div className="space-y-6">
      <PageHeader
        title="Billing plans"
        description="Create and manage the subscription tiers tenants can choose from"
        action={
          <Button tone="action" onClick={handleCreate}>
            <Plus />
            Add billing plan
          </Button>
        }
      />

      <SurfaceCard>
        <SurfaceCardHeader>
          <SurfaceCardTitle>Billing plans</SurfaceCardTitle>
          <SurfaceCardDescription>
            {plans.length} {plans.length === 1 ? "plan" : "plans"}
            {ordered.length > 1 &&
              ". Drag a plan by its grip to set the order on the pricing page and in onboarding."}
          </SurfaceCardDescription>
          <SurfaceCardAction>
            <OrderSaveStatus
              status={order.status}
              onUndo={() => order.undo(orderedIds)}
            />
          </SurfaceCardAction>
        </SurfaceCardHeader>
        <SurfaceCardContent>
          {plans.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Tags />
                </EmptyMedia>
                <EmptyTitle>No billing plans yet</EmptyTitle>
                <EmptyDescription>
                  Create a plan to give businesses something to subscribe to.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <SortableHeadCell />
                  <TableHead>Name</TableHead>
                  <TableHead>Model</TableHead>
                  <TableHead>Pricing</TableHead>
                  <TableHead>Limits</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <SortableTableBody
                items={ordered}
                getLabel={(plan) => plan.name}
                onReorder={(ids) => order.reorder(ids, orderedIds)}
              >
                {ordered.map((plan) => (
                  <SortableTableRow key={plan.id} id={plan.id} label={plan.name}>
                    {planCells(plan)}
                  </SortableTableRow>
                ))}
                {archived.map((plan) => (
                  <TableRow key={plan.id}>
                    <SortableSpacerCell />
                    {planCells(plan)}
                  </TableRow>
                ))}
              </SortableTableBody>
            </Table>
          )}
        </SurfaceCardContent>
      </SurfaceCard>

      <BillingPlanDialog
        key={dialogSession}
        mode={dialogMode}
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        onSaved={handleSaved}
        plan={editingPlan}
        addons={addons}
      />

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Billing Plan</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete &quot;{deleteTarget?.name}&quot;?
              If no tenant is currently on this plan, it&apos;s removed
              permanently. If any tenant still is, it&apos;s archived instead
              (hidden from new signups, but existing tenants on it are
              unaffected) rather than deleted outright, since that would break
              their billing record.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={loadingId === deleteTarget?.id}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={handleConfirmDelete}
              disabled={loadingId === deleteTarget?.id}
              variant="destructive"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
