/**
 * What moving to a different billing plan would cost a tenant in capability.
 *
 * ## Why this exists at all
 *
 * A tenant whose plan fee has lapsed has two ways out, not one: pay the fee,
 * or move to a plan they can actually afford. Without the second, the only
 * option for somebody short of money this month is to stop paying - which
 * loses the account rather than the difference between two tiers.
 *
 * But a cheaper plan has smaller limits, and a tenant already over them is
 * the normal case rather than the edge one: that is usually *why* they are
 * on the larger plan. So a downgrade cannot simply be refused (that puts
 * them back to "pay or leave") and cannot silently proceed either.
 *
 * ## What "frozen" means, and what it does not
 *
 * Limits in this codebase are enforced at **creation** time -
 * `maxCustomers` in the portal's can-purchase check, routers and locations
 * when they are added. Nothing walks the existing rows and deletes the
 * excess, and nothing here asks it to.
 *
 * So a tenant who downgrades below their usage keeps everything they have.
 * What they lose is the ability to add more of it until they are back under
 * the cap. Their third router keeps serving customers; they just cannot
 * register a fourth. That is a far smaller consequence than "you will lose a
 * router", and the warning has to say the true version, because the
 * frightening one would stop people taking the cheaper plan that keeps their
 * account alive.
 *
 * `maxCustomers` is the one with a sharper edge: it is checked before a
 * *sale*, so a tenant over that cap stops being able to take on new
 * customers. Existing ones keep buying - `can-purchase` lets a known
 * customer through regardless - but the business stops growing until they
 * move back up or enough customers go 30 days without buying. That is worth
 * naming explicitly rather than lumping in with the others.
 */

import { CUSTOMER_OVERFLOW, PLAN_LIMIT_CATALOG } from "@/lib/plan-limit-catalog";
import { DAY_MS, PLAN_INTERVAL_MS } from "@/lib/billing-periods";
import type { BillingPlan } from "@/types/schemas";

export interface TenantUsage {
  routers: number;
  locations: number;
  customers: number;
}

export interface PlanLimitBreach {
  /** Which cap, as the field name, so the UI can order them consistently. */
  limit: "maxRouters" | "maxLocations" | "maxCustomers";
  /** How many they have now. */
  current: number;
  /** What the plan being moved to allows. */
  allowed: number;
  /** One sentence, in the second person, naming the real consequence. */
  consequence: string;
}

/**
 * Every cap the tenant is already over on the plan they are moving to.
 *
 * Empty for an upgrade, for a sideways move, and for a downgrade by someone
 * who is comfortably inside the smaller limits - which is why the dialog can
 * show a plain confirm in the common case and only escalate when this comes
 * back non-empty.
 *
 * A `null` limit is unlimited, never zero. Reading it as zero would report
 * every unlimited plan as a breach of everything, which is exactly backwards.
 */
export function describePlanDowngrade(
  usage: TenantUsage,
  target: BillingPlan,
  /**
   * The tenant sells beyond the customer limit (overflow billing live for
   * them). Then going over it on the new plan means its overflow fee, not new
   * customers being turned away, and the warning has to say that one.
   */
  sellsBeyondCustomerLimit = false
): PlanLimitBreach[] {
  const checks: Array<{
    limit: PlanLimitBreach["limit"];
    current: number;
    allowed: number | null;
  }> = [
    // What each one stops while over, in lib/plan-limit-catalog.ts, so the
    // usage panel's "over" row says the same as this warning did.
    {
      limit: "maxRouters",
      current: usage.routers,
      allowed: target.limits.maxRouters,
    },
    {
      limit: "maxLocations",
      current: usage.locations,
      allowed: target.limits.maxLocations,
    },
    {
      limit: "maxCustomers",
      current: usage.customers,
      allowed: target.limits.maxCustomers,
    },
  ];

  const breaches: PlanLimitBreach[] = [];

  for (const check of checks) {
    if (check.allowed === null) continue;
    if (check.current <= check.allowed) continue;
    breaches.push({
      limit: check.limit,
      current: check.current,
      allowed: check.allowed,
      consequence:
        check.limit === "maxCustomers" &&
        sellsBeyondCustomerLimit &&
        target.billingModel !== "free" &&
        target.overflowFeePercent !== null &&
        target.overflowFeePercent !== undefined
          ? CUSTOMER_OVERFLOW.whileOver(check.allowed, target.overflowFeePercent)
          : PLAN_LIMIT_CATALOG[check.limit].whileOver(check.allowed),
    });
  }

  return breaches;
}

/**
 * Where a plan change leaves the tenant's paid time (`nextBillingDate`).
 *
 * Paid time stands, and the new fee applies from the next payment. Whether the move
 * happens now at all is `planChangeTiming` below: an upgrade with paid time ahead pays
 * the difference first, and a cheaper plan waits for the paid time to run out, so by
 * the time this runs there is no paid time either way to be unfair about. The one
 * exception is moving from a free plan to a paid one with no paid
 * time ahead: the fee is owed from the moment of the change, so the date is set to now
 * and the grace window runs from it. Left alone, the debt would be dated from the
 * account's creation (`resolvePaymentDueSince`) and lock the tenant on the spot.
 *
 * Only from a free plan: a tenant already owing on a paid plan who switches to another
 * paid one keeps their debt's date, or changing plan would restart the grace window.
 */
export function paidThroughAfterPlanChange(input: {
  oldMonthlyFee: number;
  newMonthlyFee: number;
  paidThrough: Date | null;
  now: Date;
}): Date | null {
  const paidAhead = input.paidThrough !== null && input.paidThrough.getTime() > input.now.getTime();
  if (input.oldMonthlyFee <= 0 && input.newMonthlyFee > 0 && !paidAhead) return input.now;
  return input.paidThrough;
}

/**
 * Below this, an upgrade's top-up is not worth a checkout: the change is free
 * and immediate. N100, in kobo.
 */
export const UPGRADE_TOP_UP_FLOOR_KOBO = 10_000;

/**
 * When a move to another plan takes effect, and what it costs now.
 *
 *  - `now`: applied at once. No paid time ahead, a sideways move, a move from
 *    a free plan, or an upgrade whose top-up is under the floor.
 *  - `top-up`: an upgrade with paid time ahead. The difference between the two
 *    fees for the paid time left is paid first, and the plan changes when that
 *    payment is applied; the billing date does not move. Without it, an
 *    upgrade was free until the next payment, so upgrading and downgrading
 *    again inside one period cost nothing.
 *  - `scheduled`: a cheaper plan (a free one or PAYE included) with paid time
 *    ahead. The tenant keeps what they paid for, and the move happens when it
 *    runs out. Moving at once used to waste the rest of the fee they had paid.
 *
 * Paid time is what lies between now (or the end of a waiver of the whole fee,
 * whose days are free whatever the plan) and `paidThrough`. It can be more
 * than one period, when the next one was paid early, and the top-up covers all
 * of it.
 *
 * The fees are what each period is billed at (the live plans' `monthlyFee`,
 * as quotes use). A partial discount is ignored: it applies to both plans
 * alike.
 */
export type PlanChangeTiming =
  | { kind: "now" }
  | { kind: "top-up"; amountKobo: number; paidThrough: Date }
  | { kind: "scheduled"; effectiveAt: Date };

export function planChangeTiming(input: {
  currentMonthlyFee: number;
  newMonthlyFee: number;
  paidThrough: Date | null;
  /** When a waiver of the whole fee ends, or null when none is live. */
  freeUntil: Date | null;
  now: Date;
  /**
   * `PlatformConfig.fairPlanChanges`. False is the escape hatch: every move is
   * made at once, as before this existed. Defaults to true.
   */
  enabled?: boolean;
}): PlanChangeTiming {
  const { currentMonthlyFee, newMonthlyFee, paidThrough, freeUntil, now } = input;
  if (input.enabled === false) return { kind: "now" };
  if (!paidThrough || paidThrough.getTime() <= now.getTime()) return { kind: "now" };
  if (newMonthlyFee === currentMonthlyFee) return { kind: "now" };
  if (newMonthlyFee < currentMonthlyFee) return { kind: "scheduled", effectiveAt: paidThrough };
  // From a free plan nothing was paid for: `paidThroughAfterPlanChange` decides.
  if (currentMonthlyFee <= 0) return { kind: "now" };

  const paidFrom = Math.max(now.getTime(), freeUntil?.getTime() ?? 0);
  const paidMsLeft = paidThrough.getTime() - paidFrom;
  if (paidMsLeft < DAY_MS) return { kind: "now" };
  const amountKobo = Math.round(((newMonthlyFee - currentMonthlyFee) * paidMsLeft) / PLAN_INTERVAL_MS);
  if (amountKobo < UPGRADE_TOP_UP_FLOOR_KOBO) return { kind: "now" };
  return { kind: "top-up", amountKobo, paidThrough };
}

/**
 * A move to a cheaper plan waiting for the paid time to run out, as stored on
 * the tenant (`Tenant.scheduledPlanChange`). Applied by
 * `applyDueScheduledPlanChange` (lib/plan-change-apply.ts).
 */
export interface ScheduledPlanChange {
  planId: string;
  planName: string;
  effectiveAt: Date;
  requestedAt: Date;
  requestedBy: string;
  /** The owner ticked the downgrade warning when they asked for it. */
  acceptFrozenLimits: boolean;
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  // The tenant cache round-trips documents through JSON (lib/tenant-cache.ts).
  if (typeof value === "string") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (value && typeof (value as { toDate?: unknown }).toDate === "function") {
    return (value as { toDate(): Date }).toDate();
  }
  return null;
}

/** The stored field, or null when it is absent or unreadable. */
export function parseScheduledPlanChange(value: unknown): ScheduledPlanChange | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const effectiveAt = asDate(v.effectiveAt);
  if (typeof v.planId !== "string" || !v.planId || !effectiveAt) return null;
  return {
    planId: v.planId,
    planName: typeof v.planName === "string" ? v.planName : "",
    effectiveAt,
    requestedAt: asDate(v.requestedAt) ?? effectiveAt,
    requestedBy: typeof v.requestedBy === "string" ? v.requestedBy : "",
    acceptFrozenLimits: v.acceptFrozenLimits === true,
  };
}

/** Whether a stored scheduled change should have happened by `now`. */
export function isScheduledChangeDue(value: unknown, now: Date): boolean {
  const change = parseScheduledPlanChange(value);
  return change !== null && change.effectiveAt.getTime() <= now.getTime();
}
