/**
 * A tenant owner moving themselves to a different billing plan.
 *
 * Owner-only and scoped by their own claims, exactly like the subscription
 * route beside it - there is no slug to spoof and no way to re-tier somebody
 * else. A superadmin has their own path at
 * `/api/superadmin/tenants/[id]/billing`; they cannot use this one, because
 * `verifyOwnerWithTenant` gives them no tenant.
 *
 * GET lists what they could move to, with the cost of each move and when it
 * would happen. PATCH asks for the move. DELETE cancels a booked one.
 *
 * ## Deliberately not behind the billing lock
 *
 * This is one of the three ways out of it. A tenant who cannot afford their
 * current tier has to be able to reach a cheaper one, or the only remaining
 * option is to abandon the account - which collects nothing and loses the
 * customer. See `lib/billing-lock.ts`. Cancelling a booked move only keeps
 * the plan they are on, so it is open too.
 *
 * ## Paid time
 *
 * When a move happens is `planChangeTiming` (lib/plan-change.ts): at once
 * with no paid time ahead; an upgrade with paid time ahead pays the
 * difference for it first and moves when that payment is applied
 * (lib/billing-charges.ts, `plan_change`); a cheaper plan with paid time
 * ahead is booked for when it runs out (lib/plan-change-apply.ts).
 *
 * The commission is the tenant's `platformFeePercent`, which Knomad Pay sales
 * read on every charge (app/api/purchase/initiate), so writing it is the
 * whole change.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { adminDb } from "@/lib/firebase-admin";
import { COLLECTIONS } from "@/lib/firebase-collections";
import { verifyOwnerWithTenant, handleAuthError } from "@/lib/auth-helpers";
import {
  getAllBillingPlans,
  getBillingPlanById,
  toPublicBillingPlan,
} from "@/lib/billing-plans";
import { countTenantUsage } from "@/lib/plan-usage";
import {
  describePlanDowngrade,
  planChangeTiming,
  type PlanChangeTiming,
  type TenantUsage,
} from "@/lib/plan-change";
import {
  applyPlanChangeNow,
  cancelScheduledPlanChange,
  schedulePlanChange,
} from "@/lib/plan-change-apply";
import { getPlanFeeState, type PlanFeeState } from "@/lib/fee-waivers";
import { startBillingCharge } from "@/lib/billing-charges";
import { notifyPlanChangeScheduled } from "@/lib/notifications";
import { formatDay } from "@/lib/utils";
import { getPlatformConfig } from "@/lib/platform-config";
import { overflowCardLine, overflowOffered, parseOverflowTerms, sellsBeyondLimit } from "@/lib/overflow";
import { resolveOverflowContext } from "@/lib/customer-seats";
import type { BillingPlan } from "@/types/schemas";

const patchSchema = z.object({
  planId: z.string().min(1, "Plan is required"),
  /**
   * Set by the dialog only once the owner has ticked the box saying they
   * understand what stops being possible. Required whenever the move would
   * put them over a limit, and ignored when it would not - so a client that
   * sends it blindly cannot turn a clean change into a warned one.
   */
  acceptFrozenLimits: z.boolean().default(false),
});

/**
 * The three counts any plan limit is measured against. Live, and the same
 * counts the usage panel shows (lib/plan-usage.ts). This used to take
 * routers and locations from the dashboard's stats cache, so the re-check
 * below could miss a router added in the last few minutes.
 */
function readUsage(tenantId: string): Promise<TenantUsage> {
  return countTenantUsage(tenantId);
}

/** When moving to `plan` would happen for this tenant, and what it costs now. */
function timingFor(state: PlanFeeState, plan: BillingPlan, now: Date, enabled: boolean): PlanChangeTiming {
  return planChangeTiming({
    enabled,
    currentMonthlyFee: state.monthlyFee,
    newMonthlyFee: plan.monthlyFee,
    paidThrough: state.paidThrough,
    // A waiver of the whole fee: its days are free on any plan, so only the
    // paid time after it is topped up.
    freeUntil: state.status === "waived" ? state.waiverEndsAt : null,
    now,
  });
}

/** Whether this tenant sells beyond the customer limit now, for the downgrade warning's wording. */
async function sellsBeyondCustomerLimit(tenant: FirebaseFirestore.DocumentData): Promise<boolean> {
  if (!tenant.planId) return false;
  const context = await resolveOverflowContext({ tenant, billingPlan: await getBillingPlanById(tenant.planId) }).catch(
    () => null
  );
  return context !== null && sellsBeyondLimit(context.state);
}

/** The timing as JSON: dates as ISO strings. */
function serializeTiming(timing: PlanChangeTiming) {
  if (timing.kind === "top-up") {
    return { kind: timing.kind, amountKobo: timing.amountKobo, paidThrough: timing.paidThrough.toISOString() };
  }
  if (timing.kind === "scheduled") {
    return { kind: timing.kind, effectiveAt: timing.effectiveAt.toISOString() };
  }
  return { kind: timing.kind };
}

function serializeScheduled(state: PlanFeeState) {
  const change = state.scheduledChange;
  return change
    ? { planId: change.planId, planName: change.planName, effectiveAt: change.effectiveAt.toISOString() }
    : null;
}

export async function GET(request: NextRequest) {
  try {
    const { tenantId } = await verifyOwnerWithTenant(
      request.headers.get("authorization")
    );

    // First: it applies a booked move that has come due, so the tenant read
    // below is already on the plan it moved to.
    const now = new Date();
    const state = await getPlanFeeState(tenantId, now);

    const tenantDoc = await adminDb
      .collection(COLLECTIONS.TENANTS)
      .doc(tenantId)
      .get();
    const tenant = tenantDoc.data();
    if (!tenant || !state) {
      return NextResponse.json(
        { success: false, error: "Tenant not found" },
        { status: 404 }
      );
    }

    const [plans, usage, config] = await Promise.all([
      // Archived plans excluded: a tenant already on one keeps it, because
      // their `planId` still resolves, but nobody may move onto a tier that
      // has been withdrawn from sale.
      getAllBillingPlans({ activeOnly: true }),
      readUsage(tenantId),
      getPlatformConfig(),
    ]);

    const selling = await sellsBeyondCustomerLimit(tenant);
    const terms = parseOverflowTerms(tenant.overflow);

    return NextResponse.json({
      success: true,
      data: {
        currentPlanId: tenant.planId ?? null,
        usage,
        // A tenant already given overflow terms takes on a new plan's rate
        // and limit by moving (lib/plan-change-apply.ts), so the dialog says
        // what they would be. Before the notice there is nothing to disclose.
        hasOverflowTerms: terms !== null,
        // Their choice at the limit, so the dialog's note does not tell a
        // tenant who chose the hard cap that they will keep selling.
        overflowMode: terms?.mode ?? null,
        scheduled: serializeScheduled(state),
        plans: plans.map((plan) => ({
          ...toPublicBillingPlan(plan),
          // Computed per plan rather than left to the browser, so the
          // warning shown and the check that enforces it are the same code.
          breaches:
            plan.id === tenant.planId ? [] : describePlanDowngrade(usage, plan, selling),
          // The same function PATCH acts on, so the price and date the
          // dialog shows are the ones the move happens at.
          change:
            plan.id === tenant.planId ? null : serializeTiming(timingFor(state, plan, now, config.fairPlanChanges)),
          // The same card line as at signup, but only for a tenant who has
          // overflow terms: moving plan carries terms over (writePlanChange)
          // and never creates them, so offering it to anyone else would
          // promise what the move does not give.
          overflowLine: overflowOffered(config.overflowBilling) && terms ? overflowCardLine(plan) : null,
        })),
      },
    });
  } catch (error) {
    console.error("GET billing plan error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const caller = await verifyOwnerWithTenant(
      request.headers.get("authorization")
    );
    const { tenantId } = caller;

    const validation = patchSchema.safeParse(await request.json());
    if (!validation.success) {
      return NextResponse.json(
        { success: false, error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

    // Before the tenant is read, for the same reason as GET.
    const now = new Date();
    const state = await getPlanFeeState(tenantId, now);

    const tenantRef = adminDb.collection(COLLECTIONS.TENANTS).doc(tenantId);
    const tenant = (await tenantRef.get()).data();
    if (!tenant || !state) {
      return NextResponse.json(
        { success: false, error: "Tenant not found" },
        { status: 404 }
      );
    }

    if (tenant.planId === validation.data.planId) {
      return NextResponse.json(
        { success: false, error: "You're already on that plan." },
        { status: 409 }
      );
    }
    if (state.scheduledChange?.planId === validation.data.planId) {
      return NextResponse.json(
        {
          success: false,
          error: `You're already moving to ${state.scheduledChange.planName} on ${formatDay(state.scheduledChange.effectiveAt)}.`,
        },
        { status: 409 }
      );
    }

    const plan = await getBillingPlanById(validation.data.planId);
    if (!plan || plan.archivedAt !== null) {
      return NextResponse.json(
        { success: false, error: "That plan isn't available." },
        { status: 404 }
      );
    }

    // Re-measured against the live counts, not the ones the dialog was
    // rendered from. A router added while the dialog sat open is exactly
    // the case where the acknowledgement they gave no longer covers what
    // they are agreeing to.
    const usage = await readUsage(tenantId);
    const breaches = describePlanDowngrade(usage, plan, await sellsBeyondCustomerLimit(tenant));

    if (breaches.length > 0 && !validation.data.acceptFrozenLimits) {
      return NextResponse.json(
        {
          success: false,
          error:
            "This plan is smaller than your current setup. Confirm you understand what it pauses before continuing.",
          data: { breaches },
        },
        { status: 409 }
      );
    }

    // The escape hatch (PlatformConfig.fairPlanChanges) is read here, so
    // switching it off changes the very next request.
    const timing = timingFor(state, plan, now, (await getPlatformConfig()).fairPlanChanges);

    if (timing.kind === "top-up") {
      // The move happens when this payment is applied, and only if the tenant
      // is still on the plan it was worked out from.
      const started = await startBillingCharge({
        kind: "plan_change",
        tenantId,
        uid: caller.uid,
        email: caller.email,
        planId: plan.id,
        fromPlanId: tenant.planId ?? null,
        quotedPaidThrough: timing.paidThrough,
        priceKobo: timing.amountKobo,
        description: `Move to ${plan.name}, ${formatDay(now)} to ${formatDay(timing.paidThrough)}`,
      });
      if (!started.ok) {
        return NextResponse.json({ success: false, error: started.error }, { status: started.status });
      }
      return NextResponse.json({
        success: true,
        data: {
          action: "checkout",
          planId: plan.id,
          planName: plan.name,
          reference: started.reference,
          checkoutUrl: started.checkoutUrl,
          amount: started.amountKobo,
        },
      });
    }

    if (timing.kind === "scheduled") {
      await schedulePlanChange({
        tenantId,
        plan,
        effectiveAt: timing.effectiveAt,
        requestedBy: caller.uid,
        acceptFrozenLimits: breaches.length > 0,
        now,
      });
      // The record of what they chose, so the day it happens is no surprise.
      await notifyPlanChangeScheduled({ tenantId, plan, effectiveAt: timing.effectiveAt });
      return NextResponse.json({
        success: true,
        data: {
          action: "scheduled",
          planId: plan.id,
          planName: plan.name,
          monthlyFee: plan.monthlyFee,
          effectiveAt: timing.effectiveAt.toISOString(),
          breaches,
        },
      });
    }

    const { paidThrough } = await applyPlanChangeNow(tenantId, plan, now, caller.uid);
    return NextResponse.json({
      success: true,
      data: {
        action: "applied",
        planId: plan.id,
        planName: plan.name,
        monthlyFee: plan.monthlyFee,
        breaches,
        paidThrough: paidThrough?.toISOString() ?? null,
        paidAhead: paidThrough !== null && paidThrough.getTime() > now.getTime(),
      },
    });
  } catch (error) {
    console.error("PATCH billing plan error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}

/** Cancels a booked move: the tenant keeps the plan they are on. */
export async function DELETE(request: NextRequest) {
  try {
    const { tenantId } = await verifyOwnerWithTenant(
      request.headers.get("authorization")
    );
    const cancelled = await cancelScheduledPlanChange(tenantId);
    if (!cancelled) {
      return NextResponse.json(
        { success: false, error: "There's no plan change booked." },
        { status: 404 }
      );
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("DELETE billing plan error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
