"use client"

import { useCallback, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import {
  PLANS_QUERY_KEY,
  usePlans,
  useTogglePlan,
  useDeletePlan,
} from "@/hooks/use-plans"
import { useOrderSave } from "@/hooks/use-order-save"
import { plansService } from "@/services/admin-service"
import { applyDisplayOrder, sortPlans } from "@/lib/display-order"
import {
  SortableHeadCell,
  SortableTableBody,
  SortableTableRow,
} from "@/components/system/sortable-table"
import { OrderSaveStatus } from "@/components/system/order-save-status"
import { useAuthStore } from "@/stores/auth-store"
import { PlanDialog } from "./plan-dialog"
import { formatDeviceCount } from "@/lib/utils"
import { Button } from "@/components/system/button"
import { Badge } from "@/components/ui/badge"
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/system/dropdown-menu"
import {
  Table,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  SurfaceCard,
  SurfaceCardAction,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card"
import { PageHeader } from "@/components/system/page-header"
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  EmptyDescription,
  EmptyContent,
} from "@/components/system/empty-state"
import {
  MapPin,
  ChevronDown,
  CreditCard,
  MoreHorizontal,
  Pencil,
  Plus,
  Trash2,
  AlertTriangle,
  RefreshCw,
} from "lucide-react"
import { Plan } from "@/types/schemas"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { toast } from "@/components/ui/toast"
import { rememberAdminLocation } from "@/lib/location-cookie"

interface Location {
  id: string
  name: string
  /**
   * Carried through because a plan's visibility to customers depends on it,
   * not just on the plan's own `active` flag -- the storefront groups plans
   * by *active* location (components/tenant/customer-home.tsx), so an active
   * plan at a deactivated location is invisible while still looking fine in
   * every admin count.
   */
  active?: boolean
}

interface PlansTableProps {
  initialPlans: Plan[];
  initialLocations: Location[];
  /** The location last chosen on an admin page (lib/admin-location.ts). */
  initialLocationId: string | null;
}

export function PlansTable({
  initialPlans,
  initialLocations,
  initialLocationId,
}: PlansTableProps) {
  // Seeded with the server component's fetch for an instant first paint -
  // every mutation below invalidates this query, which refetches just this
  // list in the background, no full page reload needed.
  const { data: plans = initialPlans } = usePlans(undefined, initialPlans)
  const queryClient = useQueryClient()
  const locations = initialLocations
  const { userRole } = useAuthStore()
  const isSuperAdmin = userRole === "superadmin"
  const togglePlan = useTogglePlan()
  const deletePlan = useDeletePlan()
  const [dialogMode, setDialogMode] = useState<"create" | "edit">("create")
  // Bumped on every open so the plan dialog mounts fresh from what it was opened for.
  const [dialogSession, setDialogSession] = useState(0)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [selectedLocation, setSelectedLocation] = useState<Location | null>(
    null
  )
  const [selectedPlan, setSelectedPlan] = useState<Plan | null>(null)
  const [planToDelete, setPlanToDelete] = useState<Plan | null>(null)
  const [filterLocationId, setFilterLocationId] = useState(initialLocationId ?? "")
  const [refreshingScript, setRefreshingScript] = useState<string | null>(null)

  // The first location when the remembered one is gone (deleted since).
  const effectiveLocationId =
    (locations.some((l) => l.id === filterLocationId) && filterLocationId) ||
    locations[0]?.id ||
    ""

  const handleToggleActive = async (planId: string, currentActive: boolean) => {
    try {
      await togglePlan.mutateAsync({ id: planId, active: !currentActive })
    } catch (error) {
      console.error("Toggle error:", error)
      alert("Failed to update plan status")
    }
  }

  const handleEditClick = (plan: Plan) => {
    setSelectedPlan(plan)
    setDialogMode("edit")
    setDialogSession((n) => n + 1)
    setDialogOpen(true)
  }

  const handleDeleteClick = (plan: Plan) => {
    setPlanToDelete(plan)
    setDeleteDialogOpen(true)
  }

  const handleConfirmDelete = async () => {
    if (!planToDelete) return

    try {
      await deletePlan.mutateAsync(planToDelete.id)
      setDeleteDialogOpen(false)
      setPlanToDelete(null)
    } catch (error) {
      console.error("Delete error:", error)
      alert("Failed to delete plan")
    }
  }

  const handleRefreshScript = async (planId: string) => {
    setRefreshingScript(planId)
    try {

      const response = await fetch(`/api/admin/plans/${planId}/push-login-script`, {
        method: "POST",
      })

      if (!response.ok) {
        const errorData = await response.json()
        throw new Error(errorData.error || "Failed to refresh script")
      }

      toast.add({
        title: "Expiry script refreshed",
        description: "The on-login script has been updated on the router.",
        type: "success",
      })
    } catch (error) {
      console.error("Refresh script error:", error)
      toast.add({
        title: "Failed to refresh",
        description: error instanceof Error ? error.message : "Unknown error occurred",
        type: "error",
      })
    } finally {
      setRefreshingScript(null)
    }
  }

  const formatPrice = (kobo: number) => {
    return `₦${(kobo / 100).toFixed(2)}`
  }

  // In the order customers see them (lib/display-order.ts), which is per
  // location - the same list the drag below rearranges.
  const filteredPlans = sortPlans(
    plans.filter((plan) => plan.locationId === effectiveLocationId)
  )
  const orderedIds = filteredPlans.map((plan) => plan.id)
  const canReorder = !isSuperAdmin && filteredPlans.length > 1

  const applyOrder = useCallback(
    (ids: string[]) => {
      // A background refetch landing now would put the old order back.
      void queryClient.cancelQueries({ queryKey: PLANS_QUERY_KEY })
      queryClient.setQueryData<Plan[]>(PLANS_QUERY_KEY, (current) =>
        current ? applyDisplayOrder(current, ids) : current
      )
    },
    [queryClient]
  )
  const saveOrder = useCallback(
    (ids: string[]) => {
      // From the plans themselves, not the location picker: an Undo pressed
      // after switching location still belongs to the location it undoes.
      const locationId = queryClient
        .getQueryData<Plan[]>(PLANS_QUERY_KEY)
        ?.find((plan) => plan.id === ids[0])?.locationId
      if (!locationId) return Promise.reject(new Error("That plan is gone. Refresh and try again."))
      return plansService.reorder(locationId, ids)
    },
    [queryClient]
  )
  const refetchPlans = useCallback(
    () => void queryClient.invalidateQueries({ queryKey: PLANS_QUERY_KEY }),
    [queryClient]
  )
  const order = useOrderSave({
    apply: applyOrder,
    save: saveOrder,
    onStale: refetchPlans,
  })

  const currentLocation = locations.find(
    (loc) => loc.id === effectiveLocationId
  )

  if (locations.length === 0) {
    return (
      <div className="space-y-6">
        <PageHeader title="Plans" description="Manage your hotspot plans" />
        <SurfaceCard>
          <SurfaceCardContent>
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <MapPin />
                </EmptyMedia>
                <EmptyTitle>No locations yet</EmptyTitle>
                <EmptyDescription>
                  You need a location before you can create plans. Add your
                  first MikroTik router on the Locations page.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </SurfaceCardContent>
        </SurfaceCard>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Plans"
        description={
          isSuperAdmin
            ? "Viewing as superadmin - read only"
            : "Manage your hotspot plans"
        }
        action={
          <div className="flex items-center gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={<Button tone="raised" />}
                className="w-[200px] justify-between"
              >
                <span className="truncate">
                  {locations.find((loc) => loc.id === effectiveLocationId)
                    ?.name || "Select location"}
                </span>
                <ChevronDown />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-[200px]">
                <DropdownMenuRadioGroup
                  value={effectiveLocationId}
                  onValueChange={(value) => {
                    if (!value) return
                    setFilterLocationId(value)
                    rememberAdminLocation(value)
                  }}
                >
                  {locations.map((location) => (
                    <DropdownMenuRadioItem
                      key={location.id}
                      value={location.id}
                    >
                      {location.name}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>

            {!isSuperAdmin && (
              <Button
                tone="action"
                onClick={() => {
                  setSelectedLocation(currentLocation || null)
                  setDialogMode("create")
                  setDialogSession((n) => n + 1)
                  setDialogOpen(true)
                }}
                disabled={!currentLocation}
              >
                <Plus />
                Add plan
              </Button>
            )}
          </div>
        }
      />

      <SurfaceCard>
        <SurfaceCardHeader>
          <SurfaceCardTitle>
            {currentLocation?.name || "Select a location"}
          </SurfaceCardTitle>
          <SurfaceCardDescription>
            {filteredPlans.length} {filteredPlans.length === 1 ? "plan" : "plans"}
            {canReorder &&
              ". Drag a plan by its grip to set the order customers see. Inactive plans keep their place."}
          </SurfaceCardDescription>
          <SurfaceCardAction>
            <OrderSaveStatus
              status={order.status}
              onUndo={() => order.undo(orderedIds)}
            />
          </SurfaceCardAction>
        </SurfaceCardHeader>
        <SurfaceCardContent>
          {currentLocation?.active === false && filteredPlans.length > 0 && (
            // The failure this prevents: an owner creates a plan, sees it
            // listed here and counted on the dashboard, opens their portal
            // and finds an empty state -- with nothing anywhere connecting
            // the two. Withholding the plan is correct; being silent is not.
            <Alert className="mb-4">
              <AlertTriangle className="size-4" />
              <AlertDescription>
                <strong>{currentLocation.name} is inactive</strong>, so none of
                these plans appear on your portal, even the active ones.
                Reactivate the location on the Locations page to start selling
                them.
              </AlertDescription>
            </Alert>
          )}
          {filteredPlans.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <CreditCard />
                </EmptyMedia>
                <EmptyTitle>No plans yet</EmptyTitle>
                <EmptyDescription>
                  Create your first plan for this location to start selling
                  vouchers.
                </EmptyDescription>
              </EmptyHeader>
              {!isSuperAdmin && (
                <EmptyContent>
                  <Button
                    tone="action"
                    scale="sm"
                    onClick={() => {
                      setSelectedLocation(currentLocation || null)
                      setDialogMode("create")
                      setDialogSession((n) => n + 1)
                      setDialogOpen(true)
                    }}
                    disabled={!currentLocation}
                  >
                    <Plus />
                    Add plan
                  </Button>
                </EmptyContent>
              )}
            </Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <SortableHeadCell />
                  <TableHead>Plan Name</TableHead>
                  <TableHead>Price</TableHead>
                  <TableHead>Duration</TableHead>
                  <TableHead>Data Limit</TableHead>
                  <TableHead>Devices</TableHead>
                  <TableHead>MikroTik Profile</TableHead>
                  <TableHead>Status</TableHead>
                  {!isSuperAdmin && (
                    <TableHead className="text-right">Actions</TableHead>
                  )}
                </TableRow>
              </TableHeader>
              <SortableTableBody
                items={filteredPlans}
                getLabel={(plan) => plan.name}
                onReorder={(ids) => order.reorder(ids, orderedIds)}
                disabled={!canReorder}
              >
                {filteredPlans.map((plan) => (
                <SortableTableRow key={plan.id} id={plan.id} label={plan.name}>
                  <TableCell className="font-medium">{plan.name}</TableCell>
                  <TableCell>{formatPrice(plan.price)}</TableCell>
                  <TableCell>{plan.duration}</TableCell>
                  <TableCell>{plan.dataLimit}</TableCell>
                  <TableCell>
                    {/* A hyphen, not a made-up "1 device": a plan saved
                        before this was captured has no value to show. */}
                    {formatDeviceCount(plan.sharedUsers) ?? "-"}
                  </TableCell>
                  <TableCell className="font-mono text-sm">
                    {plan.mikrotikProfile}
                  </TableCell>
                  <TableCell>
                    <Badge variant={plan.active ? "default" : "secondary"}>
                      {plan.active ? "Active" : "Inactive"}
                    </Badge>
                  </TableCell>
                  {!isSuperAdmin && (
                    <TableCell className="text-right">
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <Button tone="ghost" scale="icon-sm">
                              <MoreHorizontal />
                              <span className="sr-only">Open menu</span>
                            </Button>
                          }
                        />
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem onClick={() => handleEditClick(plan)}>
                            <Pencil className="mr-2 h-4 w-4" />
                            Edit
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onClick={() => handleRefreshScript(plan.id)}
                            disabled={refreshingScript === plan.id}
                          >
                            <RefreshCw className={`mr-2 h-4 w-4 ${refreshingScript === plan.id ? "animate-spin" : ""}`} />
                            Refresh Expiry Script
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            onClick={() =>
                              handleToggleActive(plan.id, plan.active)
                            }
                            disabled={togglePlan.isPending}
                          >
                            {plan.active ? "Deactivate" : "Activate"}
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            variant="destructive"
                            onClick={() => handleDeleteClick(plan)}
                          >
                            <Trash2 className="mr-2 h-4 w-4" />
                            Delete
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TableCell>
                  )}
                </SortableTableRow>
                ))}
              </SortableTableBody>
            </Table>
          )}
        </SurfaceCardContent>
      </SurfaceCard>

      {!isSuperAdmin && selectedLocation && dialogMode === "create" && (
        <PlanDialog
          key={dialogSession}
          mode="create"
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          onSuccess={() => setDialogOpen(false)}
          locationId={selectedLocation.id}
          locationName={selectedLocation.name}
        />
      )}

      {!isSuperAdmin && dialogMode === "edit" && (
        <PlanDialog
          key={dialogSession}
          mode="edit"
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          onSuccess={() => setDialogOpen(false)}
          plan={selectedPlan}
        />
      )}

      {!isSuperAdmin && (
        <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete Plan</AlertDialogTitle>
              <AlertDialogDescription>
                Are you sure you want to delete &quot;{planToDelete?.name}&quot;?
                This action cannot be undone. Customers will no longer be able to
                purchase this plan.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={deletePlan.isPending}>
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                onClick={handleConfirmDelete}
                disabled={deletePlan.isPending}
                variant="destructive"
              >
                {deletePlan.isPending ? "Deleting..." : "Delete"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  )
}
