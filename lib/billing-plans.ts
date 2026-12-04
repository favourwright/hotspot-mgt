import { asc, count, eq } from "drizzle-orm";
import { db, type Tx } from "@/lib/db";
import { billingPlans, tenants } from "@/lib/db-schema";
import { newId, parseRow } from "@/lib/db-rows";
import {
  BillingPlan,
  BillingPlanSchema,
  CreateBillingPlanInput,
  UpdateBillingPlanInput,
} from "@/types/schemas";
import { getPlatformConfig } from "@/lib/platform-config";
import { createDocCache } from "@/lib/doc-cache";
import type { FeeBearer } from "@/lib/processing-fees";
import {
  nextDisplayPosition,
  writeDisplayOrder,
  type OrderScope,
} from "@/lib/display-order-server";

/**
 * Billing plans are a price list: read on every entitlement check, every
 * checkout and every portal render, written only by the superadmin routes in
 * this same process. That is exactly the shape lib/doc-cache.ts exists for.
 *
 * One captive-portal page render used to read the *same* plan document three
 * times - planGrants, resolveFeeBearer and the customer-limit check.
 *
 * `null` is cached too. A tenant pointed at a deleted plan would otherwise
 * re-read the miss on every single request, which is the one case where the
 * cache would be doing nothing at all.
 *
 * Every writer below calls invalidateBillingPlan(). A plan edited by a
 * superadmin must be right on the page they land on next, not in five
 * minutes.
 */
const PLAN_CACHE_MS = 5 * 60 * 1000;
const planCache = createDocCache<BillingPlan | null>(PLAN_CACHE_MS);

/**
 * The public price list, as the landing page shows it.
 *
 * Cached as one entry rather than read per request, for the same reason
 * `lib/plans-cache.ts` exists: this is a page nobody has to log in for,
 * so its reads scale with visitors rather than with anybody's clicking,
 * and `getAllBillingPlans` is an uncached collection query that bills a
 * read per plan document every time it runs.
 *
 * Excludes `internal` plans. Those are the ones the company puts its own
 * accounts on, comped through a plan rather than paid for, and a price
 * list is the last place they belong.
 */
const PUBLIC_PLANS_KEY = "public";
const publicPlansCache = createDocCache<BillingPlan[]>(PLAN_CACHE_MS);

export async function getPublicBillingPlans(): Promise<BillingPlan[]> {
  return publicPlansCache.get(PUBLIC_PLANS_KEY, async () => {
    const plans = await getAllBillingPlans({ activeOnly: true });
    return plans.filter((plan) => !plan.internal);
  });
}

export function invalidateBillingPlan(id: string): void {
  planCache.invalidate(id);
  // The list is derived from the same documents, so any write that
  // invalidates one plan invalidates the list it appears in. Every writer
  // already calls this, which is what keeps the public page from showing
  // a price the superadmin has just changed.
  publicPlansCache.invalidate(PUBLIC_PLANS_KEY);
}

function parseBillingPlanRow(row: typeof billingPlans.$inferSelect): BillingPlan {
  return parseRow(BillingPlanSchema, "billingPlans", row);
}

/** The plan with this id, or null; uncached. */
async function readBillingPlan(id: string, q: Tx | ReturnType<typeof db> = db()): Promise<BillingPlan | null> {
  const [row] = await q.select().from(billingPlans).where(eq(billingPlans.id, id));
  return row ? parseBillingPlanRow(row) : null;
}

/**
 * List all billing plans (superadmin management view includes archived
 * ones), ordered for display.
 */
export async function getAllBillingPlans(options?: {
  activeOnly?: boolean;
}): Promise<BillingPlan[]> {
  // Ties on sortOrder fall back to the id, as Firestore's ordering did.
  const rows = await db()
    .select()
    .from(billingPlans)
    .where(options?.activeOnly ? eq(billingPlans.active, true) : undefined)
    .orderBy(asc(billingPlans.sortOrder), asc(billingPlans.id));
  return rows.map(parseBillingPlanRow);
}

/**
 * Who the payment provider takes its fee from on a tenant's voucher sales.
 *
 * The tenant's billing plan decides when it says so; otherwise the
 * platform-wide default stands. Both checkout paths resolve it through here
 * so the storefront and the captive portal can never disagree about who is
 * paying, which they would the moment one of them read the plan and the
 * other read the platform config.
 *
 * Falls back to the platform default on a missing or unreadable plan rather
 * than assuming `tenant`: silently moving the provider's fee onto a tenant
 * is a charge they did not agree to, so the safe direction is the platform
 * continuing to absorb it.
 */
export async function resolveFeeBearer(
  planId: string | null | undefined
): Promise<FeeBearer> {
  const platformConfig = await getPlatformConfig();
  if (!planId) return platformConfig.feeBearer;

  const plan = await getBillingPlanById(planId);
  return plan?.feeBearer ?? platformConfig.feeBearer;
}

/**
 * Inside a transaction, pass it as `tx`: a cache miss then reads on that
 * connection instead of waiting for another from the pool, which a full pool
 * of such transactions would never get.
 */
export async function getBillingPlanById(
  id: string,
  tx?: Tx
): Promise<BillingPlan | null> {
  return planCache.get(id, () => readBillingPlan(id, tx));
}

/**
 * The list a billing plan's `sortOrder` is a position in: the active plans.
 * Archived ones are listed after them and never shown to a new tenant, so
 * they hold no place; one that comes back is put last.
 */
function orderedBillingPlans(): OrderScope {
  return { table: billingPlans, where: eq(billingPlans.active, true) };
}

/** One past the last active plan. Every billing plan has a position, so the
 * null that means "an unplaced list" cannot happen here; 0 is safe if it did. */
async function lastBillingPosition(): Promise<number> {
  return (await nextDisplayPosition(orderedBillingPlans())) ?? 0;
}

/**
 * Refuses a plan save that would leave any plan's overflow fee below the
 * pay-as-you-earn rate, or give a free plan one (lib/overflow.ts). Checked
 * across every plan with this one as it would be saved, because raising the
 * PAYE plan's own rate can push another plan's overflow fee under it.
 */
export async function assertOverflowRates(
  edited: Pick<BillingPlan, "monthlyFee" | "platformFeePercent" | "billingModel" | "active"> & {
    id: string | null;
    overflowFeePercent: number | null;
  }
): Promise<void> {
  const { overflowRateFloor, overflowRateProblem } = await import("@/lib/overflow");
  const others = (await getAllBillingPlans()).filter((p) => p.id !== edited.id);
  const all = [...others, { ...edited, id: edited.id ?? "(new)" }];
  const floor = overflowRateFloor(all);
  for (const p of all) {
    const problem = overflowRateProblem({
      overflowFeePercent: p.overflowFeePercent ?? null,
      billingModel: p.billingModel,
      floor,
    });
    if (problem) {
      throw new OverflowRateError(p.id === edited.id || p.id === "(new)" ? problem : `${problem} (plan "${"name" in p ? p.name : p.id}")`);
    }
  }
}

export class OverflowRateError extends Error {}

export async function createBillingPlan(
  input: CreateBillingPlanInput
): Promise<BillingPlan> {
  const now = new Date();
  const [created] = await db()
    .insert(billingPlans)
    .values({
      ...input,
      id: newId(),
      sortOrder: await lastBillingPosition(),
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
    })
    .returning();
  invalidateBillingPlan(created.id);
  return parseBillingPlanRow(created);
}

export async function updateBillingPlan(
  id: string,
  input: UpdateBillingPlanInput
): Promise<void> {
  // Switching "Selectable by new tenants" back on is a restore by another
  // name, so it gets the same place a restore does: last.
  let reactivated: { sortOrder: number } | Record<string, never> = {};
  if (input.active === true) {
    const current = await readBillingPlan(id);
    if (current?.active === false) {
      reactivated = { sortOrder: await lastBillingPosition() };
    }
  }

  await updateExisting(id, { ...input, ...reactivated, updatedAt: new Date() });
  invalidateBillingPlan(id);
}

/**
 * Put the active plans in the order of `ids`, which must name every active
 * plan exactly once. Throws `StaleOrderError` when it does not.
 */
export async function reorderBillingPlans(ids: readonly string[]): Promise<void> {
  await writeDisplayOrder(orderedBillingPlans(), ids);
  for (const id of ids) invalidateBillingPlan(id);
}

/**
 * Updates an existing plan, and throws if there is none: Firestore's
 * `update()` did, and a silent no-op would report success for nothing.
 */
async function updateExisting(
  id: string,
  values: Partial<typeof billingPlans.$inferInsert>
): Promise<void> {
  const updated = await db()
    .update(billingPlans)
    .set(values)
    .where(eq(billingPlans.id, id))
    .returning({ id: billingPlans.id });
  if (updated.length === 0) throw new Error(`Billing plan ${id} not found`);
}

/** Soft-delete - marks inactive, never a real delete. Used when at least one
 * tenant still references this plan by id. */
export async function archiveBillingPlan(id: string): Promise<void> {
  await updateExisting(id, { active: false, archivedAt: new Date(), updatedAt: new Date() });
  invalidateBillingPlan(id);
}

/** How many tenants currently reference this plan - the only thing that
 * decides whether a delete can be permanent or must fall back to archive. */
export async function getTenantCountForPlan(planId: string): Promise<number> {
  const [row] = await db().select({ n: count() }).from(tenants).where(eq(tenants.planId, planId));
  return row.n;
}

/**
 * Delete a billing plan - permanently, if (and only if) no tenant currently
 * references it by id; otherwise falls back to archiving it, since hard-
 * deleting a plan a tenant points to would orphan that tenant's billing
 * record. Returns which outcome actually happened, so the caller can tell
 * the difference.
 */
export async function deleteBillingPlan(
  id: string
): Promise<{ hardDeleted: boolean; tenantCount: number }> {
  const tenantCount = await getTenantCountForPlan(id);

  if (tenantCount === 0) {
    await db().delete(billingPlans).where(eq(billingPlans.id, id));
    invalidateBillingPlan(id);
    return { hardDeleted: true, tenantCount: 0 };
  }

  await archiveBillingPlan(id);
  return { hardDeleted: false, tenantCount };
}

export async function restoreBillingPlan(id: string): Promise<void> {
  await updateExisting(id, {
    active: true,
    archivedAt: null,
    sortOrder: await lastBillingPosition(),
    updatedAt: new Date(),
  });
  invalidateBillingPlan(id);
}

/**
 * The subset of a plan that is safe to hand a browser.
 *
 * No internal timestamps. Extracted because two
 * places now list plans for someone to choose between - onboarding, and an
 * owner changing their own plan from settings - and a field added to one
 * copy and not the other is a card that renders differently depending on
 * where you opened it from.
 */
export function toPublicBillingPlan(plan: BillingPlan) {
  return {
    id: plan.id,
    name: plan.name,
    description: plan.description,
    billingModel: plan.billingModel,
    monthlyFee: plan.monthlyFee,
    platformFeePercent: plan.platformFeePercent,
    // Public: a tenant moving plan takes on its overflow fee, so the card or
    // dialog that offers the move must be able to say what it is.
    overflowFeePercent: plan.overflowFeePercent ?? null,
    transactionFeeFlat: plan.transactionFeeFlat,
    billingInterval: plan.billingInterval,
    trialDays: plan.trialDays,
    limits: plan.limits,
    features: plan.features,
    // Public: it is what the plan card advertises, nothing more.
    includedAddons: plan.includedAddons ?? [],
    featureList: plan.featureList,
    badge: plan.badge,
    sortOrder: plan.sortOrder,
    contactUrl: plan.contactUrl,
  };
}
