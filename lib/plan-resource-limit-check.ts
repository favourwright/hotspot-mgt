import { AuthError } from "@/lib/auth-helpers";
import { getBillingPlanById } from "@/lib/billing-plans";
import { count, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { locations, routers } from "@/lib/db-schema";
import { readTenantRow } from "@/lib/tenant-row";
import type { CapacityCheckSql } from "@/lib/tenant-capacity";
import {
  isAtPlanLimit,
  planLimitMessage,
  type PlanResourceLimit,
} from "@/lib/plan-resource-limits";

const COUNTED_TABLE: Record<PlanResourceLimit, typeof routers | typeof locations> = {
  maxRouters: routers,
  maxLocations: locations,
};

/**
 * The collection a router or location limit counts. The usage panel
 * (lib/plan-usage.ts) counts through this too, so the number an owner is
 * shown is the one a create is refused on.
 */
export function planLimitCounted(tenantId: string, limit: PlanResourceLimit): CapacityCheckSql["counted"] {
  const table = COUNTED_TABLE[limit];
  return { table, where: eq(table.tenantId, tenantId) };
}

/** How many of the limited thing the tenant holds now. */
export async function countPlanResource(tenantId: string, limit: PlanResourceLimit): Promise<number> {
  const { table, where } = planLimitCounted(tenantId, limit);
  const [row] = await db().select({ n: count() }).from(table).where(where);
  return row.n;
}

/** What one plan limit allows this tenant, and the query it is counted with. */
export async function planLimitCheck(
  tenantId: string,
  limit: PlanResourceLimit
): Promise<CapacityCheckSql> {
  const planId = (await readTenantRow(tenantId))?.planId;
  // A missing plan does not block anything, the same as `maxCustomers`.
  const plan = planId ? await getBillingPlanById(planId) : null;
  const allowed = plan?.limits[limit] ?? null;

  return {
    counted: planLimitCounted(tenantId, limit),
    allowed,
    fullMessage: allowed === null ? "" : planLimitMessage(limit, allowed, plan?.name),
    fullStatus: 403,
  };
}

/**
 * Throws a 403 when the tenant has no room for another router or location.
 *
 * An early answer, not the guarantee. Call it before any side effect (the
 * WireGuard peer in `/api/admin/routers/provision`, the router connection
 * test on a create) so a tenant at their limit is told before anything is
 * spent. The create itself re-checks inside its write with
 * `createWithinCapacity` (lib/tenant-capacity.ts), which is what stops two
 * simultaneous requests both taking the last seat.
 *
 * The count is live rather than `getCachedTenantStats`, because an owner who
 * has just deleted a router must be able to register its replacement straight
 * away.
 *
 * Only creation is limited. A tenant who downgrades keeps everything they
 * already run: see `lib/plan-change.ts`.
 */
export async function assertWithinPlanLimit(
  tenantId: string,
  limit: PlanResourceLimit
): Promise<void> {
  const check = await planLimitCheck(tenantId, limit);
  if (check.allowed === null) return;

  if (isAtPlanLimit(await countPlanResource(tenantId, limit), check.allowed)) {
    throw new AuthError(check.fullMessage, 403);
  }
}
