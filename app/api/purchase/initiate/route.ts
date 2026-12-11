/**
 * The only way a voucher charge starts.
 *
 * The browser never chooses the reference, the amount, the split or the
 * metadata that names the tenant, plan and buyer. It asks here: this route
 * checks the buyer may purchase, works out the amount and split
 * (lib/processing-fees.ts), writes a `pendingPurchases` record, starts the
 * charge at Knomad Pay with the tenant's share split to their payee, and
 * hands back Monnify's checkout. Fulfilment honours what the record says,
 * not what the charge says.
 *
 * POST, not GET: it has side effects, and it starts a charge.
 *
 * This is also where the tenant's pre-purchase decision hook runs
 * (lib/decision-hooks.ts): after the platform's own eligibility checks and
 * before the record and the charge, so a blocked purchase never costs the
 * customer anything and never needs a refund.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleAuthError, resolvePurchaser } from "@/lib/auth-helpers";
import { getTenantBySlug } from "@/lib/firestore-helpers";
import { checkPurchaseEligibility } from "@/lib/purchase-eligibility";
import { getPlatformConfig } from "@/lib/platform-config";
import { resolveFeeBearer } from "@/lib/billing-plans";
import { estimateProcessingFee, tenantPaymentFee } from "@/lib/processing-fees";
import { knomadPaySplit, startKnomadPayCharge, tenantPaymentReturnUrl } from "@/lib/knomad-pay";
import { repairTenantPayee } from "@/lib/knomad-pay-payees";
import {
  clearStartUnclear,
  createPendingPurchase,
  getPendingPurchase,
  markStartUnclear,
  mintPurchaseReference,
} from "@/lib/pending-purchases";
import { resumeRefusal, type CheckoutFacts } from "@/lib/checkout-resume";
import { parsePurchaseIntent } from "@/lib/voucher-renewal";
import { rateLimit } from "@/lib/rate-limit";
import { runPrePurchaseHook } from "@/lib/decision-hooks";
import { chargedCommission, decideOverflow, releaseSeatHold } from "@/lib/customer-seats";

const initiateSchema = z.object({
  tenantSlug: z.string().min(1),
  planId: z.string().min(1),
  locationId: z.string().min(1),
  /** The buyer's answer to "who is this for", when the dialog asked. */
  intent: z.enum(["reuse", "fresh"]).nullable().optional(),
  /**
   * Captive portal only: the router told the page which device is asking.
   * Recorded so the device can be logged in after payment; never trusted
   * for authorisation.
   */
  deviceMac: z
    .string()
    .regex(/^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/)
    .nullable()
    .optional(),
  deviceIp: z
    .string()
    .regex(/^\d{1,3}(\.\d{1,3}){3}$/)
    .nullable()
    .optional(),
  /**
   * The checkout an earlier tap could not start because the payment provider
   * did not answer. Resumed only if it is this buyer's and nothing it agreed
   * to has changed (lib/checkout-resume.ts); otherwise ignored.
   */
  resumeReference: z.string().regex(/^hs_\d+_[0-9a-f]{16}$/).nullable().optional(),
});

/**
 * Per buyer. Generous for a person (a double tap, a cancelled popup and a
 * retry), tight for a script. Deliberately no per-tenant cap here: that
 * would throttle a tenant's own busy evening.
 */
const INITIATE_LIMIT = { max: 10, windowMs: 60_000 };

export async function POST(request: NextRequest) {
  try {
    const purchaser = await resolvePurchaser(request.headers.get("authorization"));

    // Keyed on the verified uid, never on anything the caller sends, so
    // the limiter's memory cannot be grown by forged keys.
    const limited = rateLimit(`initiate:${purchaser.uid}`, INITIATE_LIMIT);
    if (!limited.ok) {
      return NextResponse.json(
        {
          success: false,
          error: "Too many attempts. Please wait a minute and try again.",
        },
        {
          status: 429,
          headers: { "Retry-After": String(Math.ceil(limited.retryAfterMs / 1000)) },
        }
      );
    }

    const validation = initiateSchema.safeParse(await request.json());
    if (!validation.success) {
      return NextResponse.json(
        { success: false, error: validation.error.issues[0].message },
        { status: 400 }
      );
    }
    const { tenantSlug, planId, locationId } = validation.data;

    const tenant = await getTenantBySlug(tenantSlug);
    if (!tenant) {
      return NextResponse.json(
        { success: false, error: "Business not found" },
        { status: 404 }
      );
    }

    const eligibility = await checkPurchaseEligibility({
      tenant,
      uid: purchaser.uid,
      planId,
      locationId,
    });
    if (!eligibility.ok || !eligibility.plan) {
      return NextResponse.json(
        {
          success: false,
          error: eligibility.ok ? "Plan not found" : eligibility.reason,
        },
        { status: eligibility.ok ? 404 : eligibility.status }
      );
    }
    const plan = eligibility.plan;
    const intent = parsePurchaseIntent(validation.data.intent);

    // The tenant's own rule, if they have one. Never throws: a hook that
    // cannot be reached resolves to the strategy the owner chose for it.
    const decision = await runPrePurchaseHook({
      tenantId: tenant.id,
      customer: {
        uid: purchaser.uid,
        email: purchaser.email,
        emailVerified: purchaser.emailVerified,
      },
      plan: { id: plan.id, name: plan.name, priceKobo: plan.price },
      location: {
        id: locationId,
        name: eligibility.location?.name ?? plan.locationName,
      },
      intent,
    });
    if (!decision.allowed) {
      return NextResponse.json(
        {
          success: false,
          // Tenant-written, already capped and flattened to one line of
          // plain text. The dialogs render it as text.
          error: decision.reason,
          data: {
            blockedByHook: true,
            code: decision.code,
            // The hook doesn't know this customer yet and has a page to
            // verify them on. The dialog sends them to /api/hooks/link/start.
            canLink: decision.canLink === true,
          },
        },
        { status: 403 }
      );
    }

    // No payee, no sale: without one the tenant's share would land in Knomad's own
    // account, and Knomad does not hold its tenants' money. The payee is made from the
    // tenant's bank details at signup or by the reconcile cron.
    if (!tenant.knomadPayeeReference) {
      console.error(`[purchase] ${tenant.slug} has no payee; sale refused`);
      return NextResponse.json(
        { success: false, error: "This business can't take payments just yet. Please try again later." },
        { status: 503 }
      );
    }

    // Overflow billing: within the customer limit or beyond it, and a seat
    // held if one is free. After the hook and the payee check, so a refused
    // buyer never holds a seat, and before the split, because a live tenant's
    // sale beyond the limit is split at the overflow rate (`chargedCommission`).
    // Never throws: a failure is a sale at the plan rate (lib/customer-seats.ts).
    const overflowDecision = eligibility.overflow
      ? await decideOverflow({
          tenantId: tenant.id,
          context: eligibility.overflow,
          customer: eligibility.customer,
          uid: purchaser.uid,
          priceKobo: plan.price,
          intent,
        })
      : null;
    const commission = chargedCommission(overflowDecision, tenant.platformFeePercent);

    const platformConfig = await getPlatformConfig();
    const feeKobo = estimateProcessingFee(plan.price, platformConfig.processingFeePassthrough);
    const amount = plan.price + feeKobo;
    const bearer = await resolveFeeBearer(tenant.planId);
    // Fixed here and never recomputed: what the tenant is told they paid is what the
    // split withholds (lib/processing-fees.ts).
    const tenantFeeKobo = tenantPaymentFee({
      bearer,
      priceKobo: plan.price,
      passedOnFeeKobo: feeKobo,
      config: platformConfig.processingFeePassthrough,
    });
    const division = knomadPaySplit({
      amountKobo: amount,
      priceKobo: plan.price,
      feeKobo,
      platformFeePercent: commission.platformFeePercent,
      bearer,
      tenantFeeKobo,
      payeeReference: tenant.knomadPayeeReference,
    });

    const deviceMac = validation.data.deviceMac ?? null;
    const deviceIp = validation.data.deviceIp ?? null;

    // What this checkout agrees to, compared field by field when a tap asks
    // to resume an earlier one (lib/checkout-resume.ts).
    const facts: CheckoutFacts = {
      tenantId: tenant.id,
      userId: purchaser.uid,
      userEmail: purchaser.email,
      planId,
      locationId,
      intent,
      deviceMac,
      deviceIp,
      amountKobo: amount,
      priceKobo: plan.price,
      feeKobo,
      platformShareKobo: division?.platformShareKobo ?? null,
      // The rate the split above was worked out at, and why. Fulfilment holds
      // the sale to it, so a plan change while the buyer pays is not a mismatch.
      platformFeePercent: commission.platformFeePercent,
      commissionBasis: commission.commissionBasis,
      overflowDecision,
      currency: "NGN",
      payeeReference: division ? tenant.knomadPayeeReference : null,
      bearer,
      tenantFeeKobo,
    };

    // Written before the charge exists: a charge that later arrives for this reference
    // is checked against this, and a charge for any other reference has no record at all.
    const freshCheckout = async (): Promise<string> => {
      const reference = mintPurchaseReference();
      await createPendingPurchase({
        reference,
        ...facts,
        hookDecision:
          decision.hookId && decision.requestId
            ? { hookId: decision.hookId, requestId: decision.requestId, outcome: decision.outcome }
            : null,
      });
      return reference;
    };

    const start = (reference: string) =>
      startKnomadPayCharge({
        reference,
        amountKobo: amount,
        currency: "NGN",
        customer: { email: purchaser.email },
        description: `${plan.name} wifi voucher`.slice(0, 100),
        callbackUrl: tenantPaymentReturnUrl(tenant.slug, reference, "voucher"),
        // They let Knomad Pay's event and the reconcile cron find the sale; the pending
        // record decides it.
        metadata: {
          planId,
          locationId,
          tenantId: tenant.id,
          userId: purchaser.uid,
          intent,
          ...(deviceMac ? { deviceMac } : {}),
          ...(deviceIp ? { deviceIp } : {}),
        },
        ...(division ? { split: division.split } : {}),
      });

    // The checkout an earlier tap could not start, when nothing it agreed to
    // has changed: Knomad Pay resumes the same charge rather than a new one,
    // which is its rule for an unclear answer. Otherwise a new checkout.
    let reference: string | null = null;
    const resumeReference = validation.data.resumeReference ?? null;
    if (resumeReference) {
      const refusal = resumeRefusal(await getPendingPurchase(resumeReference), facts, new Date());
      if (refusal) {
        console.info(`[initiate] not resuming ${resumeReference}: ${refusal}`);
      } else {
        reference = resumeReference;
      }
    }
    const resumed = reference !== null;
    reference ??= await freshCheckout();

    let started = await start(reference);
    // The resumed charge turned out to be over (the gateway gave up on it) or
    // was refused: that one cannot be paid, so start a new one once.
    if (
      resumed &&
      ((started.ok && (started.charge.status === "failed" || started.charge.status === "expired")) ||
        (!started.ok && !started.unclear))
    ) {
      console.info(`[initiate] ${reference} cannot be resumed (${started.ok ? started.charge.status : started.code}); starting a new checkout`);
      reference = await freshCheckout();
      started = await start(reference);
    }

    // The tenant's sub-account is gone at the provider (Knomad Pay keeps no full account
    // numbers, so it cannot set it up again itself). Set up again from the tenant's bank
    // details, then one new checkout: the refused one is failed and cannot be paid.
    if (!started.ok && started.code === "PAYEE_STALE" && division) {
      const repair = await repairTenantPayee(tenant).catch((error: Error) => ({ kind: "unavailable" as const, detail: error.message }));
      console.warn(`[initiate] ${tenant.slug}'s payee was stale; repair: ${repair.kind}`);
      if (repair.kind === "repaired") {
        reference = await freshCheckout();
        started = await start(reference);
      }
    }

    if (!started.ok || !started.charge.checkoutUrl) {
      // Nothing can be paid without a checkout, so the orphaned record is harmless and
      // ages out with the rest. A seat held for it is given back now rather than
      // in half an hour, so it cannot push the next buyer beyond the limit.
      if (overflowDecision?.seat === "take") {
        await releaseSeatHold(tenant.id, purchaser.uid).catch(() => undefined);
      }
      console.error(
        `[initiate] Knomad Pay charge failed for ${reference}: ${
          started.ok ? "no checkout" : `${started.code} ${started.message} (after ${started.attempts} tries)`
        }`
      );
      if (!started.ok && started.unclear) {
        // The provider did not answer. Nothing was charged, and the buyer's
        // next tap resumes this same checkout (lib/checkout-resume.ts), so
        // tapping again later does not pile up new ones.
        await markStartUnclear(reference, started.code).catch((error: Error) =>
          console.error(`[initiate] could not mark ${reference} resumable: ${error.message}`)
        );
        return NextResponse.json(
          {
            success: false,
            code: "PROVIDER_UNAVAILABLE",
            error:
              "The payment provider isn't answering right now. You have not been charged. Please try again in a few minutes.",
            data: { resumeReference: reference },
          },
          { status: 503 }
        );
      }
      return NextResponse.json(
        { success: false, error: "We couldn't start the payment. Please try again in a moment." },
        { status: 502 }
      );
    }
    if (resumed) {
      await clearStartUnclear(reference).catch((error: Error) =>
        console.error(`[initiate] could not clear ${reference}: ${error.message}`)
      );
    }
    return NextResponse.json({
      success: true,
      data: { reference, checkoutUrl: started.charge.checkoutUrl, amount },
    });
  } catch (error) {
    console.error("Purchase initiate error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
