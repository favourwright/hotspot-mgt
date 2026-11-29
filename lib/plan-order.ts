import { adminDb } from "@/lib/firebase-admin";
import { TENANT_COLLECTIONS } from "@/lib/firebase-collections";
import {
  nextDisplayPosition,
  writeDisplayOrder,
} from "@/lib/display-order-server";
import { invalidateTenantPlans } from "@/lib/plans-cache";

/**
 * A tenant plan's position is among its own location's plans, inactive ones
 * included: switching a plan off and on again should not lose its place.
 * Reading the order back: `sortPlans` in lib/display-order.ts.
 */
function locationPlans(
  tenantId: string,
  locationId: string
): FirebaseFirestore.Query {
  return adminDb
    .collection(TENANT_COLLECTIONS.plans(tenantId))
    .where("locationId", "==", locationId);
}

/**
 * Where a new plan at this location goes: last, or unplaced (`null`) while
 * the location's plans have never been reordered. See `nextDisplayPosition`.
 */
export function nextPlanPosition(
  tenantId: string,
  locationId: string
): Promise<number | null> {
  return nextDisplayPosition(locationPlans(tenantId, locationId));
}

/**
 * Put one location's plans in the order of `ids`, which must name every plan
 * at that location exactly once. Throws `StaleOrderError` when it does not.
 */
export async function reorderLocationPlans(
  tenantId: string,
  locationId: string,
  ids: readonly string[]
): Promise<void> {
  await writeDisplayOrder(locationPlans(tenantId, locationId), ids);
  // The storefront and portal cache the plan list; customers should see the
  // new order on their next page view, not in a minute.
  invalidateTenantPlans(tenantId);
}
