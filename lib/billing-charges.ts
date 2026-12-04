/**
 * Payments to the platform itself: a plan period, an addon, voucher generation credits,
 * or a paid plan at signup.
 * One record per payment, in `billingCharges/{reference}`, taken through Knomad Pay
 * with no split (the money is Knomad's own), on Monnify's checkout in a frame.
 *
 * The record is written before the charge is started and says what the money is for,
 * so nothing about it is taken from the browser: whoever reports the payment (the
 * dialog, Knomad Pay's event, or the reconcile cron) only names the reference, and
 * `confirmBillingCharge` asks the gateway and applies it once. Applying extends
 * `nextBillingDate` (plan) or the entitlement's `currentPeriodEnd` (addon) by one period
 * from where the paid time ends (lib/billing-periods.ts), in a transaction that flips
 * the record to `applied`, so three reporters racing still buy one period.
 *
 * A signup charge is different: there is no tenant yet. It is claimed by
 * `create-tenant`, in the same batch that creates the tenant (`claimSignupCharge`).
 *
 * A payment that cleared and cannot be applied (it does not match its record, or what
 * it bought is gone) is held: recorded in `paymentReviews` and emailed to the platform,
 * as a voucher sale's is (`holdForReview`), so that "we've been alerted" is true. For
 * now a person can only refund it from there.
 */
import { readAddon } from "@/lib/addon-row";
import { randomBytes } from "crypto";
import { and, eq, gte } from "drizzle-orm";
import { db, type Tx } from "@/lib/db";
import { billingCharges, entitlements, paymentReviews, platformRevenue } from "@/lib/db-schema";
import { lockTenantFields, readTenantFields, setTenantFields } from "@/lib/tenant-row";
import { signupPaymentReturnUrl, startKnomadPayCharge, tenantPaymentReturnUrl, verifyKnomadPayCharge } from "@/lib/knomad-pay";
import type { PaymentStanding } from "@/lib/payment-standing";
import { getPlatformConfig } from "@/lib/platform-config";
import { estimateProcessingFee } from "@/lib/processing-fees";
import { getEffectiveBilling } from "@/lib/fee-waivers";
import { addonIntervalMs, DAY_MS, PLAN_INTERVAL_MS } from "@/lib/billing-periods";
import { invalidateBillingLock } from "@/lib/billing-lock";
import {
  notifyPlanPaid,
  notifyPlatformBillingPayment,
  notifyPlatformPaymentReview,
  notifyPurchaseReceived,
} from "@/lib/notifications";
import type { PaymentReviewKind } from "@/lib/payment-review-kinds";
import { formatDay, formatNaira } from "@/lib/utils";
import { getBillingPlanById } from "@/lib/billing-plans";
import { afterPlanChange, refreshTenantCache, writePlanChange } from "@/lib/plan-change-apply";
import { parseScheduledPlanChange } from "@/lib/plan-change";
import { chargeRevenue, revenueEntryId } from "@/lib/platform-revenue";
import { addPurchasedCredits } from "@/lib/voucher-generation";

/**
 * `plan_change`: an upgrade's top-up, the difference between two plans' fees for the
 * paid time left (lib/plan-change.ts). The plan changes when it is applied, not
 * before; the billing date does not move.
 */
export type BillingChargeKind = "plan" | "addon" | "credits" | "signup" | "plan_change";

export interface BillingCharge {
  reference: string;
  kind: BillingChargeKind;
  /** Null for a signup, until the tenant it creates exists. */
  tenantId: string | null;
  uid: string;
  email: string;
  /** For `plan_change`, the plan being moved to; otherwise the plan paid for. */
  planId: string | null;
  /** For `plan_change`: the plan the top-up was worked out from. Null otherwise. */
  fromPlanId: string | null;
  /**
   * For `plan_change`: the paid-through date the top-up was priced up to. A
   * renewal paid before the top-up lands lengthens the paid time, and the
   * amount no longer covers it, so applying is refused if this has moved.
   */
  quotedPaidThrough: Date | null;
  addonKey: string | null;
  /** For `credits`: how many voucher generation credits it buys. */
  credits: number | null;
  /** What is being bought, in kobo, before the processing fee. */
  priceKobo: number;
  /** The processing fee passed on to the payer (PlatformConfig's passthrough). */
  feeKobo: number;
  /** What the charge asks for: price plus fee. */
  amountKobo: number;
  /** For a signup: the promo code the price was worked out with. */
  couponCode: string | null;
  /**
   * `held`: paid, and could not be applied; recorded in `paymentReviews` and the
   * platform told. `refunded`: a person refunded it from that review.
   */
  status: "pending" | "applied" | "held" | "refunded";
  /** The period it bought, once applied (none for a one-time addon or a signup). */
  periodFrom: Date | null;
  periodTo: Date | null;
  createdAt: Date;
  appliedAt: Date | null;
}

type ChargeRow = typeof billingCharges.$inferSelect;

const theCharge = (reference: string) => eq(billingCharges.reference, reference);

/** The charge, locked until the transaction ends. */
async function lockCharge(tx: Tx, reference: string): Promise<ChargeRow | undefined> {
  const [row] = await tx.select().from(billingCharges).where(theCharge(reference)).for("update");
  return row;
}

async function writeChargeRevenue(tx: Tx, charge: BillingCharge, tenantId: string, paidAt: Date): Promise<void> {
  await tx
    .insert(platformRevenue)
    .values({ id: revenueEntryId("charge", charge.reference), ...chargeRevenue({ ...charge, tenantId, paidAt }) })
    .onConflictDoNothing();
}

/**
 * Tells the platform a tenant's payment was applied. Only the call that applied
 * it sends this, beside the owner's receipt; a failure is logged, never thrown,
 * because the payment has already been given.
 */
function tellPlatform(charge: BillingCharge, tenantId: string, item: string, detail: string): Promise<void> {
  return notifyPlatformBillingPayment({
    tenantId,
    reference: charge.reference,
    item,
    amountKobo: charge.amountKobo,
    detail,
  }).catch((error) => console.error(`[billing] platform email for ${charge.reference} not sent:`, error));
}

/**
 * The platform revenue entry for a charge being applied, written in the same
 * transaction or batch that flips it to `applied`, so a charge is never
 * applied without its entry or the reverse (lib/platform-revenue.ts).
 */


function fromStored(row: ChargeRow): BillingCharge {
  return {
    reference: row.reference,
    kind: row.kind as BillingChargeKind,
    tenantId: row.tenantId,
    uid: row.uid,
    email: row.email,
    planId: row.planId,
    fromPlanId: row.fromPlanId,
    quotedPaidThrough: row.quotedPaidThrough,
    addonKey: row.addonKey,
    credits: row.credits,
    priceKobo: row.priceKobo,
    feeKobo: row.feeKobo,
    amountKobo: row.amountKobo,
    couponCode: row.couponCode,
    status: row.status as BillingCharge["status"],
    periodFrom: row.periodFrom,
    periodTo: row.periodTo,
    createdAt: row.createdAt,
    appliedAt: row.appliedAt,
  };
}

export async function getBillingCharge(reference: string): Promise<BillingCharge | null> {
  const [row] = await db().select().from(billingCharges).where(theCharge(reference));
  return row ? fromStored(row) : null;
}

/** The processing fee passed on for a price, under the platform's current setting. */
export async function passedOnFee(priceKobo: number): Promise<number> {
  const config = await getPlatformConfig();
  return estimateProcessingFee(priceKobo, config.processingFeePassthrough);
}

export type StartResult =
  | { ok: true; reference: string; checkoutUrl: string; amountKobo: number }
  | { ok: false; status: number; error: string };

/**
 * Records what a payment is for, then asks Knomad Pay for a checkout. The price is the
 * caller's, worked out on the server from the plan, addon or coupon; the fee is added
 * here. A charge the gateway does not start is left pending and never applied.
 */
export async function startBillingCharge(input: {
  kind: BillingChargeKind;
  tenantId: string | null;
  uid: string;
  email: string;
  planId?: string | null;
  fromPlanId?: string | null;
  quotedPaidThrough?: Date | null;
  addonKey?: string | null;
  credits?: number | null;
  priceKobo: number;
  couponCode?: string | null;
  description: string;
}): Promise<StartResult> {
  if (!Number.isInteger(input.priceKobo) || input.priceKobo <= 0) {
    return { ok: false, status: 409, error: "There is nothing to pay." };
  }
  const feeKobo = await passedOnFee(input.priceKobo);
  const amountKobo = input.priceKobo + feeKobo;
  const reference = `bill_${Date.now()}_${randomBytes(8).toString("hex")}`;

  // Back to where the payer left from: their tenant's subdomain, or signup.
  let callbackUrl: string;
  if (input.tenantId) {
    const slug = (await readTenantFields(input.tenantId))?.slug;
    if (typeof slug !== "string") return { ok: false, status: 404, error: "Tenant not found" };
    callbackUrl = tenantPaymentReturnUrl(slug, reference, "billing");
  } else {
    callbackUrl = signupPaymentReturnUrl(reference);
  }
  await db().insert(billingCharges).values({
    reference,
    kind: input.kind,
    tenantId: input.tenantId,
    uid: input.uid,
    email: input.email,
    planId: input.planId ?? null,
    fromPlanId: input.fromPlanId ?? null,
    quotedPaidThrough: input.quotedPaidThrough ?? null,
    addonKey: input.addonKey ?? null,
    credits: input.credits ?? null,
    priceKobo: input.priceKobo,
    feeKobo,
    amountKobo,
    couponCode: input.couponCode ?? null,
    status: "pending",
    periodFrom: null,
    periodTo: null,
    gateway: "knomadpay",
    createdAt: new Date(),
    appliedAt: null,
  });

  const started = await startKnomadPayCharge({
    reference,
    amountKobo,
    currency: "NGN",
    customer: { email: input.email },
    description: input.description.slice(0, 100),
    callbackUrl,
    metadata: {
      purpose: "billing",
      kind: input.kind,
      ...(input.tenantId ? { tenantId: input.tenantId } : {}),
      ...(input.planId ? { planId: input.planId } : {}),
      ...(input.addonKey ? { addonKey: input.addonKey } : {}),
    },
  });

  if (!started.ok) {
    console.error(`[billing] ${reference} not started: ${started.code} ${started.message} (after ${started.attempts} tries)`);
    return { ok: false, status: 502, error: "The payment page could not be opened. Please try again." };
  }
  if (!started.charge.checkoutUrl) {
    console.error(`[billing] ${reference} started with no checkout link`);
    return { ok: false, status: 502, error: "The payment page could not be opened. Please try again." };
  }
  return { ok: true, reference, checkoutUrl: started.charge.checkoutUrl, amountKobo };
}

export type ConfirmResult =
  | { state: "applied"; charge: BillingCharge }
  /** A signup charge that has been paid: create-tenant claims it. */
  | { state: "paid"; charge: BillingCharge }
  /** Not paid, or not known to be: `standing` says which (lib/payment-standing.ts). */
  | { state: "unpaid"; detail: string; standing: PaymentStanding }
  /** Paid, and could not be applied: held for a person (`holdForReview`). */
  | { state: "held"; charge: BillingCharge }
  | { state: "refused"; error: string };

/** What an apply step says when the payment cannot be applied: held by the caller. */
type Hold = { state: "hold"; kind: PaymentReviewKind; detail: string };

/**
 * Whether a billing charge has been paid, and if so, what it bought, applied once.
 * Safe to call any number of times, from anywhere.
 */
export async function confirmBillingCharge(reference: string): Promise<ConfirmResult> {
  const charge = await getBillingCharge(reference);
  if (!charge) return { state: "refused", error: "No such payment." };
  if (charge.status === "applied") return { state: "applied", charge };
  if (charge.status === "held") return { state: "held", charge };
  if (charge.status === "refunded") return { state: "refused", error: "This payment was refunded." };

  const verified = await verifyKnomadPayCharge(reference);
  if (!verified.success) {
    return { state: "unpaid", detail: verified.error, standing: verified.standing };
  }
  // Knomad Pay has checked the amount paid against the amount asked, with Monnify. The
  // record is checked too, so a charge started for one thing cannot be read as another.
  const paid = verified.data;
  if (paid.amount !== charge.amountKobo) {
    return holdForReview(charge, paid, {
      state: "hold",
      kind: "billing_amount_mismatch",
      detail: `Charged ${paid.amount} kobo, recorded ${charge.amountKobo}`,
    });
  }
  if (paid.customerEmail.toLowerCase() !== charge.email.toLowerCase()) {
    return holdForReview(charge, paid, {
      state: "hold",
      kind: "billing_wrong_account",
      detail: `Paid as ${paid.customerEmail}, recorded for ${charge.email}`,
    });
  }
  const paidAt = new Date(paid.paidAt);
  const at = Number.isNaN(paidAt.getTime()) ? new Date() : paidAt;

  if (charge.kind === "signup") return { state: "paid", charge };
  const result =
    charge.kind === "plan"
      ? await applyPlanCharge(charge, at)
      : charge.kind === "plan_change"
        ? await applyPlanChangeCharge(charge, at)
        : charge.kind === "credits"
          ? await applyCreditsCharge(charge, at)
          : await applyAddonCharge(charge, at);
  return result.state === "hold" ? holdForReview(charge, paid, result) : result;
}

/**
 * Holds a payment that cleared and cannot be applied: the record flips to `held` (so no
 * reporter tries it again) and a `paymentReviews` document is written, in one
 * transaction; the platform is emailed by the one call that wrote it.
 */
async function holdForReview(
  charge: BillingCharge,
  paid: { amount: number; currency: string; customerEmail: string },
  hold: Hold
): Promise<ConfirmResult> {
  console.error(`[billing] ${charge.reference} paid but not applied: ${hold.kind} (${hold.detail})`);
  const review = {
    purpose: "billing",
    reference: charge.reference,
    tenantId: charge.tenantId ?? "",
    kind: hold.kind,
    detail: hold.detail,
    amountKobo: paid.amount,
    currency: paid.currency,
    chargedEmail: paid.customerEmail,
    buyerUid: charge.uid,
    buyerEmail: charge.email,
    planId: charge.planId,
    locationId: null,
    deviceMac: null,
    billingKind: charge.kind,
    addonKey: charge.addonKey,
    credits: charge.credits,
  };

  const recorded = await db().transaction(async (tx) => {
    await tx
      .update(billingCharges)
      .set({ status: "held" })
      .where(and(theCharge(charge.reference), eq(billingCharges.status, "pending")));
    const made = await tx
      .insert(paymentReviews)
      .values({ ...review, createdAt: new Date(), resolvedAt: null, resolution: null })
      .onConflictDoNothing()
      .returning({ reference: paymentReviews.reference });
    return made.length > 0;
  });

  if (recorded) {
    await notifyPlatformPaymentReview({
      tenantId: charge.tenantId,
      reference: charge.reference,
      kind: hold.kind,
      detail: hold.detail,
      amountKobo: paid.amount,
      chargedEmail: paid.customerEmail,
    }).catch((error) => console.error(`[billing] review email for ${charge.reference} not sent:`, error));
  }
  return { state: "held", charge: { ...charge, status: "held" } };
}

const latest = (...dates: (Date | null)[]) =>
  new Date(Math.max(...dates.filter((d): d is Date => d !== null).map((d) => d.getTime())));

async function applyPlanCharge(charge: BillingCharge, paidAt: Date): Promise<ConfirmResult | Hold> {
  const tenantId = charge.tenantId!;
  // Read before the transaction: the plan and a waiver are not changed by paying, and
  // the transaction re-reads what is (the tenant's paid time and this record). The live
  // plan's fee, as the status and the quote read it (lib/fee-waivers.ts).
  const billing = await getEffectiveBilling(tenantId, paidAt);
  if (!billing) return { state: "hold", kind: "billing_tenant_missing", detail: `Tenant ${tenantId} not found` };
  // Free time is not paid for twice: a whole-fee waiver's days come first.
  const freeUntil =
    billing.waiver && billing.discountKobo >= billing.planMonthlyFee ? billing.waiver.endsAt : null;

  const { applied, slug, didApply } = await db().transaction(async (tx) => {
    const current = await lockCharge(tx, charge.reference);
    const tenant = await lockTenantFields(tx, tenantId);
    if (!tenant) throw new Error(`tenant ${tenantId} not found`);
    const slug = tenant.slug as string;
    if (current?.status === "applied") return { applied: fromStored(current), slug, didApply: false };
    const periodFrom = latest(paidAt, ((tenant.nextBillingDate as Date | undefined) ?? null), freeUntil);
    const periodTo = new Date(periodFrom.getTime() + PLAN_INTERVAL_MS);
    const now = new Date();
    // A move to a cheaper plan booked for when the paid time ran out now waits
    // for this newly paid time to run out too: they have paid for another
    // period of this plan, so they keep it for that period. Left alone, the
    // move happened on the old date and the period just paid for went to the
    // cheaper plan.
    const booked = parseScheduledPlanChange(tenant.scheduledPlanChange);
    const moveBooking =
      booked && booked.effectiveAt.getTime() < periodTo.getTime()
        ? { scheduledPlanChange: { ...tenant.scheduledPlanChange, effectiveAt: periodTo } }
        : {};
    await setTenantFields(tx, tenantId, { nextBillingDate: periodTo, updatedAt: now, ...moveBooking });
    await tx
      .update(billingCharges)
      .set({ status: "applied", periodFrom, periodTo, appliedAt: now })
      .where(theCharge(charge.reference));
    await writeChargeRevenue(tx, charge, tenantId, paidAt);
    return { applied: { ...charge, status: "applied" as const, periodFrom, periodTo, appliedAt: now }, slug, didApply: true };
  });

  invalidateBillingLock(tenantId);
  refreshTenantCache(slug);
  // A receipt, from the one call that applied it, however many raced to.
  if (didApply) {
    await notifyPlanPaid(tenantId, applied.periodTo!, charge.amountKobo).catch((error) =>
      console.error(`[billing] receipt for ${charge.reference} not sent:`, error)
    );
    const plan = charge.planId ? await getBillingPlanById(charge.planId).catch(() => null) : null;
    await tellPlatform(
      charge,
      tenantId,
      `A month of ${plan?.name ?? "their plan"}`,
      `Paid from ${formatDay(applied.periodFrom!)} to ${formatDay(applied.periodTo!)}.`
    );
  }
  console.info(`[billing] ${charge.reference}: plan for ${tenantId} paid to ${applied.periodTo?.toISOString()}`);
  return { state: "applied", charge: applied };
}

/**
 * An upgrade's top-up: the tenant moves to the plan it was for, in the transaction
 * that flips the charge to `applied`, with its revenue entry. The fields written are
 * the same as any plan change (`writePlanChange`), and the paid-until date stays
 * where it was: the top-up paid for the higher fee up to it.
 *
 * Held for a person, not applied, when the move no longer makes sense: the tenant
 * changed plan between starting the payment and paying (the top-up was worked out
 * from a plan they are no longer on), or the plan has gone.
 */
async function applyPlanChangeCharge(charge: BillingCharge, paidAt: Date): Promise<ConfirmResult | Hold> {
  const tenantId = charge.tenantId!;
  const plan = charge.planId ? await getBillingPlanById(charge.planId) : null;
  if (!plan) {
    return { state: "hold", kind: "billing_plan_changed", detail: `Plan ${charge.planId ?? "(none)"} no longer exists` };
  }

  const outcome = await db().transaction(async (tx) => {
    const current = await lockCharge(tx, charge.reference);
    const tenant = await lockTenantFields(tx, tenantId);
    if (!tenant) return { ok: false as const, hold: `Tenant ${tenantId} not found` };
    if (current?.status === "applied") {
      return { ok: true as const, applied: fromStored(current), slug: tenant.slug as string, paidThrough: null, didApply: false };
    }
    if (tenant.planId !== charge.fromPlanId) {
      return {
        ok: false as const,
        hold: `Worked out from plan ${charge.fromPlanId}, but the tenant is now on ${tenant.planId ?? "(none)"}`,
      };
    }
    // The paid time it was priced for has changed, a renewal most likely:
    // the top-up no longer covers it, so a person decides, as for a plan change.
    const paidThroughNow = ((tenant.nextBillingDate as Date | undefined) ?? null)?.getTime() ?? null;
    const quoted = charge.quotedPaidThrough?.getTime() ?? null;
    if (quoted !== null && paidThroughNow !== quoted) {
      return {
        ok: false as const,
        hold: `Priced for paid time to ${charge.quotedPaidThrough!.toISOString()}, but it now runs to ${
          paidThroughNow === null ? "(none)" : new Date(paidThroughNow).toISOString()
        }`,
      };
    }
    const now = new Date();
    const { paidThrough } = await writePlanChange(tx, { tenantId, tenant, plan, now, by: charge.uid });
    await tx.update(billingCharges).set({ status: "applied", appliedAt: now }).where(theCharge(charge.reference));
    await writeChargeRevenue(tx, charge, tenantId, paidAt);
    return {
      ok: true as const,
      applied: { ...charge, status: "applied" as const, appliedAt: now },
      slug: tenant.slug as string,
      paidThrough,
      didApply: true,
    };
  });

  if (!outcome.ok) return { state: "hold", kind: "billing_plan_changed", detail: outcome.hold };
  await afterPlanChange(tenantId, outcome.slug);
  // A receipt, from the one call that applied it, however many raced to.
  if (outcome.didApply) {
    const next = outcome.paidThrough
      ? ` Your next plan payment, due ${formatDay(outcome.paidThrough)}, is ${formatNaira(plan.monthlyFee)}.`
      : "";
    await notifyPurchaseReceived(tenantId, {
      item: `Move to the ${plan.name} plan`,
      amountKobo: charge.amountKobo,
      detail: `You're now on ${plan.name}, with everything it includes.${next}`,
      path: "/admin/settings",
    }).catch((error) => console.error(`[billing] receipt for ${charge.reference} not sent:`, error));
    const fromPlan = charge.fromPlanId ? await getBillingPlanById(charge.fromPlanId).catch(() => null) : null;
    const paidThrough = charge.quotedPaidThrough ?? outcome.paidThrough;
    const daysLeft = paidThrough ? Math.max(0, (paidThrough.getTime() - charge.createdAt.getTime()) / DAY_MS) : null;
    const pricing =
      fromPlan && paidThrough && daysLeft !== null
        ? ` The difference between ${formatNaira(plan.monthlyFee)} and ${formatNaira(fromPlan.monthlyFee)} a month, for the ${daysLeft.toFixed(1)} of 30 days left of their paid month (to ${formatDay(paidThrough)}).`
        : "";
    await tellPlatform(
      charge,
      tenantId,
      `Upgrade to ${plan.name}`,
      `Moved from ${fromPlan?.name ?? "their previous plan"} to ${plan.name}.${pricing}`
    );
  }
  console.info(`[billing] ${charge.reference}: ${tenantId} moved to ${plan.id}`);
  return { state: "applied", charge: outcome.applied };
}

/**
 * Credits bought online: the balance, a `purchase` entry on the credit ledger keyed by
 * this charge, the charge flipped to `applied`, and its revenue entry, in one
 * transaction. The quota code needs no change: credits are credits, however bought.
 */
async function applyCreditsCharge(charge: BillingCharge, paidAt: Date): Promise<ConfirmResult | Hold> {
  const tenantId = charge.tenantId!;
  const credits = charge.credits;
  if (!credits || credits <= 0) return { state: "hold", kind: "billing_credits_missing", detail: "The record names no credits" };

  const { applied, balance } = await db().transaction(async (tx) => {
    const current = await lockCharge(tx, charge.reference);
    if (current?.status === "applied") return { applied: fromStored(current), balance: null };
    // Reads the balance, then writes it: before any write of ours.
    const balance = await addPurchasedCredits(tx, { tenantId, credits, reference: charge.reference, email: charge.email });
    const now = new Date();
    await tx.update(billingCharges).set({ status: "applied", appliedAt: now }).where(theCharge(charge.reference));
    await writeChargeRevenue(tx, charge, tenantId, paidAt);
    return { applied: { ...charge, status: "applied" as const, appliedAt: now }, balance };
  });

  // A receipt, from the one call that applied it (the only one with a balance).
  if (balance !== null) {
    await notifyPurchaseReceived(tenantId, {
      item: `${credits} voucher generation credits`,
      amountKobo: charge.amountKobo,
      detail: `You now have ${balance} credits. They are used after your plan's codes each cycle, and they never expire.`,
      path: "/admin/generate",
    }).catch((error) => console.error(`[billing] receipt for ${charge.reference} not sent:`, error));
    await tellPlatform(charge, tenantId, `${credits} voucher generation credits`, `Their balance is now ${balance} credits.`);
  }

  console.info(`[billing] ${charge.reference}: ${credits} credits for ${tenantId}`);
  return { state: "applied", charge: applied };
}

async function applyAddonCharge(charge: BillingCharge, paidAt: Date): Promise<ConfirmResult | Hold> {
  const tenantId = charge.tenantId!;
  const key = charge.addonKey!;
  const addon = await readAddon(key);
  if (!addon) return { state: "hold", kind: "billing_addon_missing", detail: `Addon ${key} not found` };
  const subscription = addon.pricingModel === "subscription";
  const interval = addon.billingInterval === "yearly" ? "yearly" : "monthly";

  const { applied, didApply } = await db().transaction(async (tx) => {
    const current = await lockCharge(tx, charge.reference);
    if (current?.status === "applied") return { applied: fromStored(current), didApply: false };
    const [held] = await tx
      .select({ currentPeriodEnd: entitlements.currentPeriodEnd, grantedAt: entitlements.grantedAt })
      .from(entitlements)
      .where(and(eq(entitlements.tenantId, tenantId), eq(entitlements.addonKey, key)))
      .for("update");
    const now = new Date();
    const periodFrom = subscription ? latest(paidAt, held?.currentPeriodEnd ?? null) : null;
    const periodTo = periodFrom ? new Date(periodFrom.getTime() + addonIntervalMs(interval)) : null;
    await writeEntitlement(tx, tenantId, {
      key,
      pricingModel: addon.pricingModel,
      amountPaid: charge.amountKobo,
      reference: charge.reference,
      currentPeriodEnd: periodTo,
      grantedAt: held?.grantedAt ?? now,
      now,
    });
    await tx
      .update(billingCharges)
      .set({ status: "applied", periodFrom, periodTo, appliedAt: now })
      .where(theCharge(charge.reference));
    await writeChargeRevenue(tx, charge, tenantId, paidAt);
    return { applied: { ...charge, status: "applied" as const, periodFrom, periodTo, appliedAt: now }, didApply: true };
  });

  // A receipt, from the one call that applied it, however many raced to.
  if (didApply) {
    await notifyPurchaseReceived(tenantId, {
      item: `${addon.name ?? key} addon`,
      amountKobo: charge.amountKobo,
      detail: applied.periodTo
        ? `It is paid until ${formatDay(applied.periodTo)}. Nothing renews by itself: we will email you before then.`
        : "It is yours to keep: there is nothing more to pay.",
      path: "/admin/addons",
    }).catch((error) => console.error(`[billing] receipt for ${charge.reference} not sent:`, error));
    await tellPlatform(
      charge,
      tenantId,
      `${addon.name ?? key} addon`,
      applied.periodTo ? `Paid until ${formatDay(applied.periodTo)}.` : "A one-time purchase."
    );
  }
  console.info(`[billing] ${charge.reference}: ${key} for ${tenantId}${applied.periodTo ? ` to ${applied.periodTo.toISOString()}` : ""}`);
  return { state: "applied", charge: applied };
}

async function writeEntitlement(
  tx: Tx,
  tenantId: string,
  e: {
    key: string;
    pricingModel: string;
    amountPaid: number;
    reference: string;
    currentPeriodEnd: Date | null;
    grantedAt: Date;
    now: Date;
  }
): Promise<void> {
  const values = {
    source: "purchase",
    status: "active",
    pricingModel: e.pricingModel,
    lastPaymentRef: e.reference,
    amountPaid: e.amountPaid,
    currentPeriodEnd: e.currentPeriodEnd,
    pastDueSince: null,
    cancelledAt: null,
    grantedAt: e.grantedAt,
    updatedAt: e.now,
  };
  await tx
    .insert(entitlements)
    .values({ tenantId, addonKey: e.key, ...values })
    .onConflictDoUpdate({ target: [entitlements.tenantId, entitlements.addonKey], set: values });
}

/**
 * For create-tenant: checks a paid signup charge is this user's, for this plan and
 * price, and not used yet, and returns the write that claims it, for the batch that
 * creates the tenant. The write is conditional on the record being as read, so two
 * signups racing with one payment cannot both create a tenant.
 */
/** The signup payment was claimed by another request first. */
export class SignupChargeTaken extends Error {
  constructor() {
    super("This payment has already been used.");
    this.name = "SignupChargeTaken";
  }
}

export async function prepareSignupClaim(input: {
  reference: string;
  uid: string;
  planId: string;
  priceKobo: number;
}): Promise<
  | {
      ok: true;
      charge: BillingCharge;
      claim: (tx: Tx, tenantId: string, period: { from: Date; to: Date }) => Promise<void>;
    }
  | { ok: false; status: number; error: string }
> {
  const confirmed = await confirmBillingCharge(input.reference);
  if (confirmed.state === "unpaid") return { ok: false, status: 402, error: "That payment has not gone through yet." };
  if (confirmed.state === "refused") return { ok: false, status: 400, error: confirmed.error };
  if (confirmed.state === "held") {
    return { ok: false, status: 409, error: "This payment is being reviewed by our team. There is no need to pay again." };
  }
  const charge = confirmed.charge;
  if (charge.kind !== "signup" || confirmed.state !== "paid") {
    return { ok: false, status: 409, error: "This payment has already been used." };
  }
  if (charge.uid !== input.uid) return { ok: false, status: 403, error: "This payment belongs to another account." };
  if (charge.planId !== input.planId || charge.priceKobo !== input.priceKobo) {
    return { ok: false, status: 400, error: "This payment was for a different plan or price." };
  }
  return {
    ok: true,
    charge,
    claim: async (tx, tenantId, period) => {
      const now = new Date();
      // Only while still unclaimed: a second signup racing on the same
      // payment finds it taken and its whole transaction rolls back.
      const claimed = await tx
        .update(billingCharges)
        .set({ status: "applied", tenantId, periodFrom: period.from, periodTo: period.to, appliedAt: now })
        .where(and(theCharge(charge.reference), eq(billingCharges.status, "pending")))
        .returning({ reference: billingCharges.reference });
      if (claimed.length === 0) throw new SignupChargeTaken();
      // When it was claimed, minutes at most after it was paid: the gateway's
      // paid time is not carried this far, and the entry needs a date.
      await writeChargeRevenue(tx, charge, tenantId, now);
    },
  };
}

/** Billing charges started since `sinceMs` and not yet applied, for the reconcile cron. */
export async function listPendingBillingCharges(sinceMs: number): Promise<BillingCharge[]> {
  const rows = await db()
    .select()
    .from(billingCharges)
    .where(and(gte(billingCharges.createdAt, new Date(sinceMs)), eq(billingCharges.status, "pending")));
  return rows.map(fromStored);
}
