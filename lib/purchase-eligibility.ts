/**
 * Whether a buyer may start paying for a plan right now. One function, so
 * the dialog's preview (`can-purchase`) and the route that actually starts
 * the charge (`/api/purchase/initiate`) cannot disagree.
 *
 * Every refusal here happens **before** the checkout opens, which is the only
 * time refusing is free. Once money has moved, fulfilment does not refuse
 * over these things; it records a payment review instead. So checking
 * plan, location and router here is what keeps those reviews rare: they
 * used to be checked only after the charge.
 */

import { adminDb } from "@/lib/firebase-admin";
import { COLLECTIONS, TENANT_COLLECTIONS } from "@/lib/firebase-collections";
import {
  getTenantCustomer,
  getActiveCustomerCount,
  parseLocation,
  parsePlan,
} from "@/lib/firestore-helpers";
import { getBillingPlanById } from "@/lib/billing-plans";
import { noteCustomerLimitRefusal } from "@/lib/customer-limit-notice";
import {
  BILLING_LOCK_PORTAL_MESSAGE,
  isTenantBillingLocked,
} from "@/lib/billing-lock";
import { countShadowRefusal, resolveOverflowContext, type OverflowContext } from "@/lib/customer-seats";
import { overflowCardLine, parseOverflowTerms, sellsBeyondLimit } from "@/lib/overflow";
import { startOverflowWithNotice } from "@/lib/overflow-notice";
import { getPlatformConfig } from "@/lib/platform-config";
import type { BillingPlan, Location, Plan, Tenant, TenantCustomer } from "@/types/schemas";

const UNAVAILABLE = "This plan isn't available right now. Please try another, or check back later.";
const FULL =
  "This business isn't accepting new customers right now. Please check back later.";

export type Eligibility =
  | {
      ok: true;
      plan: Plan | null;
      location: Location | null;
      /**
       * What this check already read, handed on so the overflow decision
       * (lib/customer-seats.ts) does not read them again on every sale.
       */
      customer: TenantCustomer | null;
      billingPlan: BillingPlan | null;
      /** Overflow billing for this tenant now, or null when off (lib/customer-seats.ts). */
      overflow: OverflowContext | null;
    }
  | { ok: false; status: number; reason: string };

/**
 * `planId` and `locationId` are optional because `can-purchase` has
 * callers that ask only "is this network full for me", exactly as before.
 * The initiate route always passes both.
 */
/**
 * Starts overflow for a full tenant who has never had terms, when overflow is
 * charging and their plan offers it, and returns the context it now sells
 * under. Null in every other case, a tenant who chose the hard cap included,
 * and on any failure: the caller then refuses, as it always did.
 */
async function startOverflowAtLimit(
  tenant: { id: string; overflow?: unknown; scheduledPlanChange?: unknown; platformFeePercent?: number },
  billingPlan: BillingPlan | null
): Promise<OverflowContext | null> {
  try {
    if (!billingPlan || parseOverflowTerms(tenant.overflow) || !overflowCardLine(billingPlan)) return null;
    if ((await getPlatformConfig()).overflowBilling !== "live") return null;
    const outcome = await startOverflowWithNotice({ tenantId: tenant.id });
    if (outcome.status !== "sent" && outcome.status !== "already") return null;
    // Read back what was written, by this call or a buyer a moment before.
    const fresh = (await adminDb.collection(COLLECTIONS.TENANTS).doc(tenant.id).get()).data();
    if (!fresh) return null;
    const context = await resolveOverflowContext({ tenant: fresh, billingPlan });
    return context && sellsBeyondLimit(context.state) ? context : null;
  } catch (error) {
    console.error(`[eligibility] overflow not started for ${tenant.id}; refusing as before:`, error);
    return null;
  }
}

export async function checkPurchaseEligibility(args: {
  tenant: Pick<Tenant, "id" | "planId"> & { overflow?: unknown; scheduledPlanChange?: unknown; platformFeePercent?: number };
  uid: string;
  planId?: string | null;
  locationId?: string | null;
}): Promise<Eligibility> {
  const { tenant, uid } = args;

  // Before any limit check, because this is not about this buyer at all:
  // the tenant owes their plan fee and has run out of grace. Existing
  // customers are refused too. Vouchers already sold keep working; only
  // the next sale stops. See lib/billing-lock.ts.
  if (await isTenantBillingLocked(tenant.id)) {
    return { ok: false, status: 402, reason: BILLING_LOCK_PORTAL_MESSAGE };
  }

  let plan: Plan | null = null;
  let location: Location | null = null;

  if (args.planId && args.locationId) {
    const [planDoc, locationDoc] = await Promise.all([
      adminDb.collection(TENANT_COLLECTIONS.plans(tenant.id)).doc(args.planId).get(),
      adminDb
        .collection(TENANT_COLLECTIONS.locations(tenant.id))
        .doc(args.locationId)
        .get(),
    ]);
    plan = parsePlan(planDoc);
    location = parseLocation(locationDoc);

    // A plan belongs to exactly one location; buying it "at" another one
    // would provision it on a router it was never configured for.
    if (!plan || !plan.active || plan.locationId !== args.locationId) {
      return { ok: false, status: 404, reason: UNAVAILABLE };
    }
    if (!location || !location.active) {
      return { ok: false, status: 404, reason: UNAVAILABLE };
    }

    const routerDoc = await adminDb
      .collection(TENANT_COLLECTIONS.routers(tenant.id))
      .doc(location.routerId)
      .get();
    if (!routerDoc.exists || !routerDoc.data()?.active) {
      return { ok: false, status: 503, reason: UNAVAILABLE };
    }
  }

  // The actual enforcement point for a plan's maxCustomers limit, measured
  // against customers active in the last 30 days. Anyone who has ever bought
  // from this tenant passes, however long ago; only a brand-new customer can
  // be blocked, and only before they have paid.
  const [existingCustomer, billingPlan] = await Promise.all([
    getTenantCustomer(tenant.id, uid),
    getBillingPlanById(tenant.planId),
  ]);
  // Never fails the check: an overflow problem is a sale at the plan rate,
  // decided later, not a refusal (lib/customer-seats.ts).
  let overflow = await resolveOverflowContext({ tenant, billingPlan: billingPlan ?? null }).catch((error) => {
    console.error(`[eligibility] overflow context for ${tenant.id} not resolved:`, error);
    return null;
  });
  // A tenant selling beyond the limit (overflow billing live for them, or
  // suspended) never turns a new customer away for it: the sale goes ahead,
  // and the checkout decides whether it is beyond the limit.
  if (!existingCustomer && !(overflow && sellsBeyondLimit(overflow.state))) {
    const maxCustomers = billingPlan?.limits.maxCustomers ?? null;
    if (maxCustomers !== null) {
      const currentCount = await getActiveCustomerCount(tenant.id);
      if (currentCount >= maxCustomers) {
        // The first time a tenant with no overflow terms is full while overflow
        // is charging, overflow starts for them here and they are told
        // (lib/overflow-notice.ts), and this customer is let in as the first
        // sale beyond the limit. Once per tenant; anything else refuses as
        // before, so a failure to start never charges anyone.
        const started = await startOverflowAtLimit(tenant, billingPlan ?? null);
        if (started) {
          overflow = started;
        } else {
          // Not awaited: the refusal is the answer, and the owner's email is
          // housekeeping that must never slow or fail it. Throttled inside.
          void noteCustomerLimitRefusal(tenant.id, maxCustomers, currentCount);
          // Overflow billing's tally of turned-away buyers. Same deal.
          void countShadowRefusal(tenant.id);
          return { ok: false, status: 403, reason: FULL };
        }
      }
    }
  }

  return { ok: true, plan, location, customer: existingCustomer, billingPlan: billingPlan ?? null, overflow };
}
