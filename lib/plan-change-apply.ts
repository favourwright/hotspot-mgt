/**
 * Every write that moves a tenant to another billing plan, in one place.
 *
 * Four paths change a tenant's plan: an owner's immediate move, a superadmin's
 * move, an upgrade's top-up being applied (lib/billing-charges.ts), and a
 * scheduled move to a cheaper plan coming due. They all write the same fields
 * (`planChangeWrite`) and invalidate the same caches (`afterPlanChange`), so a
 * field added to one cannot be missed by another. When each path is taken is
 * decided by `planChangeTiming` (lib/plan-change.ts).
 *
 * ## A scheduled change is applied by whoever looks first
 *
 * Billing state here is derived when read, not stored (lib/fee-waivers.ts),
 * and a lapsed fee locks a tenant on the plan they are on. So a move to PAYE
 * that waited for a daily job would leave the tenant on their old plan after
 * the paid time ran out: owing its fee, and locked over it. Instead
 * `getPlanFeeState`, which the billing lock and every billing page read,
 * applies a due change before it decides anything, and the `plan-fee-due`
 * cron sweeps the rest. The transaction re-reads the change, so two of them
 * racing apply it once and email once.
 */

import { adminDb } from "@/lib/firebase-admin";
import { COLLECTIONS } from "@/lib/firebase-collections";
import { getBillingPlanById } from "@/lib/billing-plans";
import { invalidateTenant } from "@/lib/tenant-cache";
import { notifyPlanChanged } from "@/lib/notifications";
import {
  paidThroughAfterPlanChange,
  parseScheduledPlanChange,
  type ScheduledPlanChange,
} from "@/lib/plan-change";
import { parseOverflowTerms, termsAfterPlanChange } from "@/lib/overflow";
import { writeTermsLogEntry } from "@/lib/overflow-terms";
import type { BillingPlan } from "@/types/schemas";

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (value && typeof (value as { toDate?: unknown }).toDate === "function") {
    return (value as { toDate(): Date }).toDate();
  }
  return null;
}

/**
 * The tenant fields a move to `plan` writes. The plan's terms are snapshotted,
 * as at signup: this is the price they agreed to, and a later edit of the plan
 * must not change what they are billed. Any scheduled change is cleared,
 * because this move replaces it.
 */
export function planChangeWrite(
  tenant: FirebaseFirestore.DocumentData,
  plan: BillingPlan,
  now: Date,
  /**
   * The current plan's live fee, as the quote and `planChangeTiming` read it.
   * Falls back to the snapshot on the tenant. Using the snapshot when the plan
   * had been repriced since signup could read a paid plan as a free one, and
   * restart the tenant's grace window on an unrelated move.
   */
  currentMonthlyFee?: number
): { paidThrough: Date | null; update: Record<string, unknown> } {
  const paidThrough = paidThroughAfterPlanChange({
    oldMonthlyFee: currentMonthlyFee ?? tenant.monthlyFee ?? 0,
    newMonthlyFee: plan.monthlyFee,
    paidThrough: toDate(tenant.nextBillingDate),
    now,
  });
  return {
    paidThrough,
    update: {
      nextBillingDate: paidThrough,
      planId: plan.id,
      planName: plan.name,
      monthlyFee: plan.monthlyFee,
      platformFeePercent: plan.platformFeePercent,
      scheduledPlanChange: null,
      updatedAt: now,
    },
  };
}

/**
 * Writes a move to `plan` inside the caller's transaction, which must already
 * have read `tenant`: the plan fields (`planChangeWrite`) and, for a tenant who
 * has overflow terms, the new plan's rate and limit with a `billingTermsLog`
 * entry. Moving plan is accepting the new plan's terms, which its card states;
 * the tenant's choice at the limit and their start date are kept.
 */
export async function writePlanChange(
  tx: FirebaseFirestore.Transaction,
  input: {
    tenantId: string;
    tenant: FirebaseFirestore.DocumentData;
    plan: BillingPlan;
    now: Date;
    /** The uid that asked, or "system" for a booked move coming due. */
    by: string;
  }
): Promise<{ paidThrough: Date | null }> {
  const { tenantId, tenant, plan, now } = input;
  // A cached read outside the transaction: a plan's price is not what the
  // transaction protects, the tenant document is.
  const current = typeof tenant.planId === "string" ? await getBillingPlanById(tenant.planId) : null;
  const { paidThrough, update } = planChangeWrite(tenant, plan, now, current?.monthlyFee);
  const terms = parseOverflowTerms(tenant.overflow);
  const nextTerms = terms ? termsAfterPlanChange(terms, plan) : null;
  tx.update(
    adminDb.collection(COLLECTIONS.TENANTS).doc(tenantId),
    nextTerms ? { ...update, overflow: nextTerms } : update
  );
  if (nextTerms) {
    writeTermsLogEntry(tx, tenantId, { terms: nextTerms, source: "plan_change", by: input.by, at: now });
  }
  return { paidThrough };
}

/**
 * After any plan change. The tenant document is cached for the portal and
 * every admin page, and the billing lock's answer may have changed either way.
 *
 * `billing-lock` is imported when called rather than at the top: it imports
 * lib/fee-waivers.ts, which imports this file to apply due changes.
 */
export async function afterPlanChange(tenantId: string, slug: string | undefined): Promise<void> {
  refreshTenantCache(slug);
  const { invalidateBillingLock } = await import("@/lib/billing-lock");
  invalidateBillingLock(tenantId);
}

/**
 * Drops the cached tenant document the portal and admin pages read.
 *
 * A booked move can be applied while a page renders (the settings page reads
 * `getPlanFeeState`), and Next allows `revalidateTag` only in Route Handlers
 * and Server Functions: there it throws, and the page would fail on the one
 * load that moved the tenant. The cache's 60 second TTL is its backstop for
 * exactly this, and nothing that charges money reads through it (a sale reads
 * the tenant uncached, app/api/purchase/initiate).
 */
export function refreshTenantCache(slug: string | undefined): void {
  if (!slug) return;
  try {
    invalidateTenant(slug);
  } catch (error) {
    console.info(`[plan-change] tenant cache for ${slug} left to expire: ${String(error)}`);
  }
}

/** Moves a tenant to `plan` now: an owner's immediate move, or a superadmin's. */
export async function applyPlanChangeNow(
  tenantId: string,
  plan: BillingPlan,
  now: Date = new Date(),
  by: string = "system"
): Promise<{ paidThrough: Date | null }> {
  const tenantRef = adminDb.collection(COLLECTIONS.TENANTS).doc(tenantId);
  const { paidThrough, slug } = await adminDb.runTransaction(async (tx) => {
    const tenant = (await tx.get(tenantRef)).data();
    if (!tenant) throw new Error(`tenant ${tenantId} not found`);
    const { paidThrough } = await writePlanChange(tx, { tenantId, tenant, plan, now, by });
    return { paidThrough, slug: tenant.slug as string | undefined };
  });
  await afterPlanChange(tenantId, slug);
  return { paidThrough };
}

/** Records a move to a cheaper plan for when the paid time runs out. Replaces any earlier one. */
export async function schedulePlanChange(input: {
  tenantId: string;
  plan: BillingPlan;
  effectiveAt: Date;
  requestedBy: string;
  acceptFrozenLimits: boolean;
  now?: Date;
}): Promise<ScheduledPlanChange> {
  const now = input.now ?? new Date();
  const change: ScheduledPlanChange = {
    planId: input.plan.id,
    planName: input.plan.name,
    effectiveAt: input.effectiveAt,
    requestedAt: now,
    requestedBy: input.requestedBy,
    acceptFrozenLimits: input.acceptFrozenLimits,
  };
  const tenantRef = adminDb.collection(COLLECTIONS.TENANTS).doc(input.tenantId);
  await tenantRef.update({ scheduledPlanChange: change, updatedAt: now });
  const slug = (await tenantRef.get()).data()?.slug;
  refreshTenantCache(typeof slug === "string" ? slug : undefined);
  return change;
}

/** Drops a scheduled change: the tenant keeps the plan they are on. False when there was none. */
export async function cancelScheduledPlanChange(tenantId: string): Promise<boolean> {
  const tenantRef = adminDb.collection(COLLECTIONS.TENANTS).doc(tenantId);
  const slug = await adminDb.runTransaction(async (tx) => {
    const tenant = (await tx.get(tenantRef)).data();
    if (!tenant || !parseScheduledPlanChange(tenant.scheduledPlanChange)) return null;
    tx.update(tenantRef, { scheduledPlanChange: null, updatedAt: new Date() });
    return (tenant.slug as string | undefined) ?? "";
  });
  if (slug === null) return false;
  refreshTenantCache(slug);
  return true;
}

/**
 * Applies the tenant's scheduled change if it is due. True only for the call
 * that applied it, which is also the one that emails the owner.
 *
 * A plan deleted since it was chosen cannot be moved to: the change is dropped
 * and logged, and the tenant stays where they are. An archived plan still
 * exists and is applied: it was on sale when they chose it.
 */
export async function applyDueScheduledPlanChange(
  tenantId: string,
  now: Date = new Date()
): Promise<boolean> {
  const tenantRef = adminDb.collection(COLLECTIONS.TENANTS).doc(tenantId);
  const change = parseScheduledPlanChange((await tenantRef.get()).data()?.scheduledPlanChange);
  if (!change || change.effectiveAt.getTime() > now.getTime()) return false;
  const plan = await getBillingPlanById(change.planId);

  const result = await adminDb.runTransaction(async (tx) => {
    const tenant = (await tx.get(tenantRef)).data();
    if (!tenant) return null;
    const current = parseScheduledPlanChange(tenant.scheduledPlanChange);
    // Cancelled or replaced since it was read: whoever did that decided.
    if (
      !current ||
      current.planId !== change.planId ||
      current.effectiveAt.getTime() !== change.effectiveAt.getTime()
    ) {
      return null;
    }
    const slug = tenant.slug as string | undefined;
    if (!plan) {
      tx.update(tenantRef, { scheduledPlanChange: null, updatedAt: now });
      return { applied: false, slug, previousPlanName: "" };
    }
    await writePlanChange(tx, { tenantId, tenant, plan, now, by: "system" });
    return { applied: true, slug, previousPlanName: String(tenant.planName ?? "") };
  });
  if (!result) return false;

  await afterPlanChange(tenantId, result.slug);
  if (!result.applied) {
    console.error(
      `[plan-change] ${tenantId} was scheduled to move to plan ${change.planId}, which no longer exists; dropped`
    );
    return false;
  }
  console.info(`[plan-change] ${tenantId} moved to ${plan!.id} as scheduled for ${change.effectiveAt.toISOString()}`);
  await notifyPlanChanged({ tenantId, previousPlanName: result.previousPlanName, plan: plan! });
  return true;
}
