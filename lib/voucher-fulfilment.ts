/**
 * Turning a successful charge into a voucher.
 *
 * This used to live inside the POST handler of /api/payment/verify, which
 * meant **fulfilment existed only as long as the buyer's browser did**. The
 * payment record, the voucher, the router user and both emails all happened
 * in that one call, and if it never landed, the gateway had the money and we had
 * nothing: no record, no alert, no email, and no way to find out.
 *
 * That is not hypothetical. A customer paid 500 naira from a captive portal
 * on 2026-10-11, got no voucher and no email, and the only trace was
 * the payment provider's own receipt. The captive portal is exactly where that call is
 * most fragile: the buyer is still behind the paywall, and the bank's 3DS
 * step navigates the page away mid-flow.
 *
 * So the work lives here, and three callers drive it:
 *
 *  - `/api/payment/verify`, the fast path, called by the browser so the
 *    portal can show credentials immediately and log the device in;
 *  - Knomad Pay's `charge.succeeded` event, which arrives server-to-server
 *    and does not care whether the browser survived;
 *  - the `payment-reconcile` cron, which asks Knomad Pay about each recent checkout.
 *
 * Whichever gets there first wins, and the others find the work done.
 *
 * ## Verified, decided, then carried out
 *
 * This module verifies the charge and decides what the router should do,
 * then writes that decision to a server-only ledger
 * (`fulfilments/{reference}`) before touching the router.
 * lib/fulfilment-runner.ts carries the decision out step by step. A process
 * that dies partway leaves a ledger the next caller resumes, where it used to
 * leave a payment with no voucher that every later caller reported as
 * "already done".
 *
 * A charge that cleared but cannot be honoured (plan switched off mid
 * checkout, the amount does not match, a router that is gone) is never
 * dropped either: it becomes a `paymentReviews` record and an email to the
 * platform, because the money has moved and a person has to decide.
 */

import { routerOffsetMinutes } from "@/lib/router-clock";
import { routerReadsOffsetTags } from "@/lib/mikrotik";
import { routerLogin } from "@/lib/router-credentials";
import { and, eq, sql } from "drizzle-orm";
import { db, type Tx } from "@/lib/db";
import { customers, fulfilments, paymentReviews, payments, platformRevenue, vouchers } from "@/lib/db-schema";
import { newId, reviveDates } from "@/lib/db-rows";
import { readRouterRow, readVoucherRow } from "@/lib/fleet-rows";
import { readTenantFields } from "@/lib/tenant-row";
import { verifyKnomadPayCharge } from "@/lib/knomad-pay";
import {
  createHotspotUser,
  findHotspotUser,
  generateVoucherCredentials,
  isMacOnline,
  loginHotspotMac,
  resetHotspotUserCounters,
  reviveHotspotUser,
  updateHotspotUser,
  type RouterConfig,
} from "@/lib/mikrotik";
import {
  getTenantLocation,
  getTenantPlan,
  getCustomerVouchers,
  getVoucherCredential,
} from "@/lib/firestore-helpers";
import {
  formatRouterExpiryComment,
  parseRouterExpiryComment,
} from "@/lib/hotspot-users";
import { routerUsernameFor } from "@/lib/voucher-credentials";
import {
  parsePurchaseIntent,
  parseRenewalModes,
  parseRouterLimitBytes,
  renewalDataLimitBytes,
  renewalExpiry,
  resolveVoucherAction,
  type RenewalModes,
  type VoucherAction,
} from "@/lib/voucher-renewal";
import type { Plan, Voucher, VoucherCredential } from "@/types/schemas";
import { getBillingPlanById } from "@/lib/billing-plans";
import { isActiveCustomer } from "@/lib/active-customers";
import { checkCustomerLimitNotice } from "@/lib/customer-limit-notice";
import {
  notifyOwnerVoucherFailed,
  notifyOwnerVoucherSold,
  notifyPlatformPaymentReview,
  notifyPlatformSplitMismatch,
  notifyVoucherPending,
  notifyVoucherReady,
  notifyVoucherRenewed,
} from "@/lib/notifications";
import { getPlatformConfig } from "@/lib/platform-config";
import {
  estimateProcessingFee,
  saleShares,
} from "@/lib/processing-fees";
import { resolveFeeBearer } from "@/lib/billing-plans";
import {
  FULFILMENT_LEASE_MS,
  isPlatformManaged,
  nextLedgerAction,
  runFulfilment,
  type Ledger,
  type LedgerIntent,
  type RunnerDeps,
  type RunnerRouter,
  type RunOutcome,
  wantsAutoLogin,
} from "@/lib/fulfilment-runner";
import type { PaymentReviewKind } from "@/lib/payment-review-kinds";
import { getPendingPurchase } from "@/lib/pending-purchases";
import { emitVoucherEvents } from "@/lib/webhooks";
import { agreedCommission, chargeAuthority, pendingMismatch } from "@/lib/charge-authority";
import { releaseSeatHold, shadowMonth, tallyOverflowSale, type OverflowDecision } from "@/lib/customer-seats";
import { UNKNOWN_STANDING, type PaymentStanding } from "@/lib/payment-standing";

export interface FulfilRequest {
  reference: string;
  planId: string;
  locationId: string;
  tenantId: string;
  /** Present for a captive-portal purchase; recorded, never trusted. */
  deviceMac?: string | null;
  /** Needed alongside the MAC to log the device in server-side. */
  deviceIp?: string | null;
  buyer: { uid: string; email: string };
}

export type FulfilResult =
  | {
      ok: true;
      /**
       * `already` means some other caller got here first. `in_progress`
       * means another caller is working on it right now: nothing is wrong,
       * but there is no voucher to hand back yet.
       */
      outcome: "already" | "issued" | "pending" | "in_progress";
      voucherId: string | undefined;
      username?: string;
      password?: string;
      autoLogin?: boolean;
    }
  | {
      ok: false;
      status: number;
      error: string;
      /** How the payment stands, for the buyer's page; never the reason it was refused. */
      standing: PaymentStanding;
    };

function fail(status: number, error: string, standing: PaymentStanding = UNKNOWN_STANDING): FulfilResult {
  return { ok: false, status, error, standing };
}

/**
 * What a buyer sees when their money arrived and we could not honour it
 * automatically. Never the internal reason ("amount does not match"): to the
 * customer that reads like their payment failed, and the one thing they must
 * not do is pay again.
 */
const REVIEW_MESSAGE =
  "Your payment was received, but we couldn't issue your voucher automatically. Support has been alerted and will sort it out - please don't pay again.";

const LEDGER_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Idempotent. Safe to call twice, concurrently, from different processes.
 *
 * The race guard is the ledger document being **created at a deterministic
 * id** derived from the reference. `create()` fails if it exists, so of two
 * callers racing past the first read, exactly one proceeds, and the other
 * finds a live lease and reports `in_progress`.
 */
export async function fulfilVoucherPurchase(
  input: FulfilRequest,
  options: {
    /**
     * Set only by the superadmin "fulfil anyway" action on a payment
     * review: a person has looked at the charge and decided to honour it.
     * Waives the checks a person can reasonably overrule (something
     * switched off, an amount or currency that does not match) and nothing
     * else: a tenant, plan, location or router that no longer exists still
     * cannot be fulfilled against.
     */
    overrideReview?: boolean;
  } = {}
): Promise<FulfilResult> {
  const { reference } = input;

  const existingLedger = await readLedger(reference);
  if (existingLedger) {
    return continueExisting(existingLedger, input.buyer.uid);
  }

  // A checkout started by /api/purchase/initiate. When there is one, it
  // decides who bought what: the request and the charge's metadata are
  // both ignored for anything to do with money or ownership. See
  // lib/charge-authority.ts.
  const pending = await getPendingPurchase(reference);
  if (pending && pending.userId !== input.buyer.uid) {
    console.warn(
      `[fulfilment] ${reference} was started by ${pending.userId}, refusing to fulfil it for ${input.buyer.uid}`
    );
    // The same message a bad reference gets: holding somebody else's
    // reference teaches the holder nothing about it.
    return fail(400, "Payment verification failed");
  }

  const tenantId = pending?.tenantId ?? input.tenantId;
  const planId = pending?.planId ?? input.planId;
  const locationId = pending?.locationId ?? input.locationId;
  const deviceMac = pending ? pending.deviceMac : (input.deviceMac ?? null);
  const deviceIp = pending ? pending.deviceIp : (input.deviceIp ?? null);
  const buyer = pending
    ? { uid: pending.userId, email: pending.userEmail }
    : input.buyer;
  const { uid: userId, email: userEmail } = buyer;

  // Without a record, the caller has to say which sale this is.
  if (!tenantId || !planId || !locationId) {
    return fail(400, "Payment verification failed");
  }

  // A sale fulfilled before the ledger existed has a payment and no ledger.
  const [payment] = await db()
    .select({ userId: payments.userId, voucherId: payments.voucherId })
    .from(payments)
    .where(and(eq(payments.tenantId, tenantId), eq(payments.reference, reference)))
    .limit(1);

  if (payment) {
    const credentials =
      payment.userId === userId
        ? await readVoucherCredentials(tenantId, payment.voucherId ?? undefined)
        : {};
    return {
      ok: true,
      outcome: "already",
      voucherId: payment.voucherId ?? undefined,
      ...credentials,
    };
  }

  // Fails for anything but a successful charge, so there is no separate
  // status check to make here.
  // Knomad Pay has checked it with Monnify before calling it succeeded.
  const paymentResult = await verifyKnomadPayCharge(reference);
  if (!paymentResult.success) {
    // How it stands is told only to the buyer whose own server-started checkout this
    // is (checked above). Without that record nothing here says whose it is, and a
    // reference held by somebody else must teach them nothing.
    return fail(402, "Payment verification failed", pending ? paymentResult.standing : UNKNOWN_STANDING);
  }
  const paymentData = paymentResult.data;

  // The reference is the only thing the browser supplies that this route
  // acts on, and a reference is just a string - so the charge has to agree
  // that this is the person who made it. Both checkout paths stamp
  // `userId` into the metadata (for the webhook's benefit), which makes the
  // transaction itself say who bought it.
  //
  // Without this, a signed-in customer who came by somebody else's genuine
  // reference could present it here and have the voucher minted in their own
  // name: the amount, plan and tenant all check out, because it is a real
  // purchase. It just is not theirs. The addon activate route checks the
  // same thing against the payer's email.
  //
  // Only enforced when the metadata actually carries a uid. A charge with
  // none has nothing to compare and is left to the checks below.
  //
  // Not a review case: the charge is real and belongs to someone else, whose
  // own webhook will fulfil it.
  const chargedUserId = paymentData.metadata?.userId;
  if (
    typeof chargedUserId === "string" &&
    chargedUserId &&
    chargedUserId !== userId
  ) {
    console.warn(
      `[fulfilment] ${reference} was bought by ${chargedUserId}, refusing to fulfil it for ${userId}`
    );
    // Deliberately the same message a bad reference gets: a caller holding
    // somebody else's reference learns nothing about whose it is.
    return fail(400, "Payment verification failed");
  }

  // From here on the money has moved. Every refusal is recorded, with
  // enough of the sale on it that a person can fulfil it later.
  const override = options.overrideReview === true;
  const review = (status: number, kind: PaymentReviewKind, detail: string) =>
    override
      ? // Already under review; the superadmin needs the real reason.
        Promise.resolve(fail(status, detail, { state: "received" }))
      : refuseForReview(status, {
          reference,
          tenantId,
          kind,
          detail,
          amountKobo: paymentData.amount,
          currency: paymentData.currency,
          chargedEmail: paymentData.customerEmail,
          buyerUid: userId,
          buyerEmail: userEmail,
          planId,
          locationId,
          deviceMac,
        });

  const platformConfig = await getPlatformConfig();

  // A charge our server never started, paid after that became the rule
  // (decision D3): it is real money, so it is recorded, but the metadata
  // naming the plan and buyer was the browser's word and nothing here can
  // vouch for it.
  const authority = chargeAuthority({
    hasPendingRecord: pending !== null,
    paidAt: paymentData.paidAt,
    cutoverAt: platformConfig.serverCheckoutRequiredSince,
  });
  if (authority === "unauthorised" && !override) {
    return review(
      400,
      "unauthorised_charge",
      "No server-started checkout for this charge, and it was paid after that became required"
    );
  }

  // A charge that does not match the checkout it claims to pay (D4).
  if (pending && !override) {
    const mismatch = pendingMismatch(pending, paymentData);
    if (mismatch) return review(400, mismatch.kind, mismatch.detail);
  }

  const tenantData = await readTenantFields(tenantId);
  if (!tenantData) {
    return review(404, "tenant_missing", "Tenant not found");
  }

  if (paymentData.currency !== "NGN" && !override) {
    return review(
      400,
      "currency_mismatch",
      `Charged in ${paymentData.currency}, expected NGN`
    );
  }

  // Logged, never blocking: the customer already paid, and refusing them a
  // voucher over a bookkeeping mismatch punishes the wrong person.
  if (
    tenantData.knomadPayeeReference &&
    paymentData.split?.payeeReference !== tenantData.knomadPayeeReference
  ) {
    console.warn("Payee mismatch on payment:", {
      reference,
      expected: tenantData.knomadPayeeReference,
      received: paymentData.split?.payeeReference,
    });
  }

  const plan = await getTenantPlan(tenantId, planId);
  if (!plan) return review(404, "plan_missing", `Plan ${planId} not found`);
  if (!plan.active && !override) {
    return review(400, "plan_inactive", `Plan ${plan.name} is no longer active`);
  }

  const expectedFee = estimateProcessingFee(
    plan.price,
    platformConfig.processingFeePassthrough
  );
  // Only without a record. With one, the amount was agreed at checkout and
  // checked above; the plan's price today may have been edited since, and
  // a customer who paid what they were quoted has paid the right amount.
  if (!pending && paymentData.amount !== plan.price + expectedFee && !override) {
    return review(
      400,
      "amount_mismatch",
      `Charged ${paymentData.amount} kobo, expected ${plan.price + expectedFee}`
    );
  }

  // The rate the sale was split at, from its checkout record. Never the
  // tenant's rate now: a plan change while the buyer was paying would read
  // as a mismatch, and later the overflow rate is per sale, not per tenant.
  const commission = agreedCommission(pending, tenantData.platformFeePercent);

  if (paymentData.split) {
    // The same rule checkout split it with (`saleShares`), from what the buyer
    // agreed to: worked out by the function that sent the split, never a second
    // copy of it, which is how a comped tenant once raised an alert on every sale.
    const { tenantShareKobo: expectedTenantShare } = saleShares({
      amountKobo: paymentData.amount,
      priceKobo: pending?.priceKobo ?? plan.price,
      feeKobo: pending?.feeKobo ?? expectedFee,
      platformFeePercent: commission.platformFeePercent,
      bearer: pending?.bearer ?? (await resolveFeeBearer(tenantData.planId)),
      // As the checkout fixed it; without a record, the old rule (saleShares).
      tenantFeeKobo: pending?.tenantFeeKobo ?? null,
    });
    const actualTenantShare = paymentData.split.tenantShareKobo;
    if (actualTenantShare !== expectedTenantShare) {
      console.warn("Tenant settlement share mismatch on payment:", {
        reference,
        expected: expectedTenantShare,
        received: actualTenantShare,
      });
      await notifyPlatformSplitMismatch({
        tenantId,
        reference,
        expectedKobo: expectedTenantShare,
        receivedKobo: actualTenantShare,
        amountKobo: paymentData.amount,
      });
    }
  }

  const location = await getTenantLocation(tenantId, locationId);
  if (!location) {
    return review(404, "location_missing", `Location ${locationId} not found`);
  }
  if (!location.active && !override) {
    return review(
      400,
      "location_inactive",
      `Location ${location.name} is no longer active`
    );
  }

  const routerData = await readRouterRow(tenantId, location.routerId);
  if (!routerData) {
    return review(404, "router_missing", `Router ${location.routerId} not found`);
  }
  if (!routerData.active && !override) {
    return review(400, "router_inactive", "Router is not active");
  }

  const routerConfig: RouterConfig = {
    ip: routerData.routerIp,
    ...routerLogin(routerData),
  };

  // ------------------------------------------- renew, or mint a new code?
  //
  // Everything above this point is unchanged by plan: it verifies the money.
  // From here the question is what the purchase should do to the router, and
  // the answer is no longer "always create another user". See
  // lib/voucher-renewal.ts for why there are three answers and not one.
  const now = new Date();
  const history = await getCustomerVouchers(tenantId, userId);
  const credential = await getVoucherCredential(tenantId, userId);
  const savedUsername = credential
    ? routerUsernameFor(credential.handle, credential.suffix)
    : null;

  // The buyer's own answer, read off the charge rather than inferred.
  // The gateway returns the metadata the checkout attached, so the browser,
  // the `charge.success` webhook and the reconciliation cron all reach the
  // same decision for the same sale. Anything missing or unrecognised
  // means "reuse", which is the behaviour that shipped first.
  const purchaseIntent = pending
    ? pending.intent
    : parsePurchaseIntent(
        (paymentData.metadata as Record<string, unknown> | undefined)?.intent
      );

  const action = resolveVoucherAction(history, {
    planId,
    locationId,
    now,
    intent: purchaseIntent,
    savedUsername,
  });

  const voucherId = newId();

  let intent: LedgerIntent | null = null;

  if (action.kind === "extend") {
    // Null means the credential it meant to extend is no longer on the
    // router, or carries a comment in no format we can safely rewrite.
    // Neither is worth failing a paid purchase over, so it falls through
    // and mints a fresh code the way it always did.
    intent = await planExtension({
      voucherId,
      routerConfig,
      previous: action.voucher,
      plan,
      now,
      deviceMac,
      buyer,
      reference,
      locationName: location.name,
      tenantId,
      modes: parseRenewalModes(tenantData),
    });
  }

  // `action.kind === "unactivated"` deliberately does nothing here. Refusing
  // a purchase is something that happens before the checkout opens
  // (/api/tenant/[slug]/can-purchase); once the money has moved, the rule
  // this codebase holds everywhere is that a payment which already succeeded
  // is never undone by anything downstream. So an unused voucher that got
  // past the pre-check simply produces a second one.
  if (!intent) {
    intent = await planMintOrRevive({
      voucherId,
      action,
      credential,
      plan,
      routerConfig,
    });
  }

  const ledger: Ledger = {
    reference,
    tenantId,
    tenantPlanId: tenantData.planId ?? null,
    buyer: { uid: userId, email: userEmail },
    plan: planSnapshot(plan),
    location: { id: location.id, name: location.name, routerId: location.routerId },
    deviceMac,
    deviceIp,
    payment: {
      amountKobo: paymentData.amount,
      payeeReference: paymentData.split?.payeeReference ?? null,
      platformShareKobo: paymentData.split?.platformShareKobo ?? null,
      tenantShareKobo: paymentData.split?.tenantShareKobo ?? null,
      providerFeeKobo: paymentData.split?.providerFeeKobo ?? null,
      // The fee the checkout charged the tenant is final; Knomad Pay's figure is only for
      // sales split by the old rule, where Monnify took its fee from the tenant's share.
      tenantFeeKobo: pending?.tenantFeeKobo ?? paymentData.split?.tenantFeeKobo ?? null,
      hasSplit: Boolean(paymentData.split),
      platformFeePercent: commission.platformFeePercent,
      commissionBasis: commission.commissionBasis,
    },
    intent,
    overflowDecision: pending?.overflowDecision ?? null,
    seat: pending?.overflowDecision?.seatAfter ?? null,
    // Fixed once, here: the tally and the payment both use it, so a sale
    // straddling Lagos midnight at a month's end counts in one month.
    overflowMonth: pending?.overflowDecision ? shadowMonth(now) : null,
    autoLoginWanted: wantsAutoLogin({
      tenantAutoLogin: tenantData.portalAutoLogin,
      purchaseIntent,
    }),
    state: "started",
    leaseUntil: new Date(now.getTime() + FULFILMENT_LEASE_MS),
    attempts: 1,
    bookkeepingApplied: false,
    router: null,
    autoLogin: false,
    activatedExpiresAt: null,
    voucherWritten: false,
    paymentWritten: false,
    eventsEmitted: false,
    notifiedAt: null,
  };

  // The race guard. Keyed by the reference, and inserted only if absent: if
  // another caller beat us here, nothing comes back and we defer to its
  // ledger instead of minting a second voucher against one charge.
  const created = await db()
    .insert(fulfilments)
    .values({
      ...ledger,
      createdAt: now,
      // When `purgeExpiredLedgers` (payment-reconcile cron) deletes it. Long
      // enough to reconcile against; the payment row is the permanent record.
      deleteAt: new Date(now.getTime() + LEDGER_RETENTION_MS),
    })
    .onConflictDoNothing()
    .returning({ reference: fulfilments.reference });
  if (created.length === 0) {
    const raced = await readLedger(reference);
    if (!raced) throw new Error(`ledger ${reference} vanished after a conflict`);
    return continueExisting(raced, userId);
  }

  const run = await runFulfilment(ledger, productionDeps(ledger), {
    firstAttempt: true,
  });
  return fromRun(run, true);
}

/** A caller found a ledger already there: report it, wait, or take it over. */
async function continueExisting(
  ledger: Ledger,
  callerUid: string
): Promise<FulfilResult> {
  const isBuyer = ledger.buyer.uid === callerUid;
  const action = nextLedgerAction(ledger, new Date());

  if (action === "in_progress") {
    return { ok: true, outcome: "in_progress", voucherId: undefined };
  }

  if (action === "done") {
    return {
      ok: true,
      outcome: "already",
      voucherId: ledger.intent.voucherId,
      ...(isBuyer
        ? { username: ledger.intent.username, password: ledger.intent.password }
        : {}),
    };
  }

  const claimed = await claimLease(ledger.reference);
  if (!claimed) {
    return { ok: true, outcome: "in_progress", voucherId: undefined };
  }

  const wasComplete = claimed.state === "complete";
  console.warn(
    `[fulfilment] resuming ${claimed.reference} (attempt ${claimed.attempts}, ` +
      `${wasComplete ? "emails only" : "unfinished"})`
  );
  const run = await runFulfilment(claimed, productionDeps(claimed), {
    firstAttempt: false,
  });

  if (wasComplete) {
    return {
      ok: true,
      outcome: "already",
      voucherId: run.voucherId,
      ...(isBuyer ? { username: run.username, password: run.password } : {}),
    };
  }
  return fromRun(run, isBuyer);
}

/**
 * Takes over a ledger whose holder's lease has run out. Transactional, so
 * of several callers arriving at once exactly one resumes.
 */
async function claimLease(reference: string): Promise<Ledger | null> {
  return db().transaction(async (tx) => {
    const ledger = await readLedger(reference, tx);
    if (!ledger) return null;
    const now = new Date();
    if (nextLedgerAction(ledger, now) !== "resume") return null;

    const leaseUntil = new Date(now.getTime() + FULFILMENT_LEASE_MS);
    const attempts = ledger.attempts + 1;
    await tx.update(fulfilments).set({ leaseUntil, attempts }).where(eq(fulfilments.reference, reference));
    return { ...ledger, leaseUntil, attempts };
  });
}

function fromRun(run: RunOutcome, isBuyer: boolean): FulfilResult {
  if (run.outcome === "pending") {
    return { ok: true, outcome: "pending", voucherId: run.voucherId };
  }
  return {
    ok: true,
    outcome: "issued",
    voucherId: run.voucherId,
    ...(isBuyer
      ? { username: run.username, password: run.password, autoLogin: run.autoLogin }
      : {}),
  };
}

/* ------------------------------------------------------- deciding */

async function planMintOrRevive(args: {
  voucherId: string;
  action: VoucherAction;
  credential: VoucherCredential | null;
  plan: Plan;
  routerConfig: RouterConfig;
}): Promise<LedgerIntent> {
  const { action, credential, plan, routerConfig } = args;

  const credentials =
    action.kind === "revive"
      ? reusedCredentials(action, credential, plan)
      : { ...generateVoucherCredentials(plan.sameCredentials ?? true), reused: false };

  // Only a reused name can already exist. A freshly generated one is eight
  // random characters, and looking it up would be a router round-trip to
  // learn nothing.
  const found = credentials.reused
    ? (await findHotspotUser(routerConfig, credentials.username)).data ?? null
    : null;

  // Absent is fine and expected: the `voucher-reap` cron deletes a hotspot
  // user a fortnight after it expires, so a customer coming back after that
  // still gets the code they know, created afresh.
  const revivable = found !== null && isPlatformManaged(found.comment);

  // Standing on somebody else's name is the one outcome worse than not
  // honouring the chosen one. The suffix makes a collision with a user the
  // tenant made by hand in Winbox vanishingly unlikely, but "unlikely" is
  // not the standard for overwriting somebody's own router config - so
  // anything without our marker falls all the way back to a random code.
  // Settled before the ledger is written, because the voucher document and
  // the router user have to agree on what the username is.
  if (found !== null && !revivable) {
    const fallback = generateVoucherCredentials(plan.sameCredentials ?? true);
    credentials.username = fallback.username;
    credentials.password = fallback.password;
  }

  return {
    kind: revivable ? "revive" : "mint",
    voucherId: args.voucherId,
    username: credentials.username,
    password: credentials.password,
  };
}

/**
 * Works out how to top up a credential the customer is already using,
 * instead of handing them a second one. Reads the router; writes nothing.
 *
 * Returns null when it cannot do that safely, in which case the caller
 * mints a fresh voucher as before. Two reasons for that, both real: the
 * router user may be gone (deleted by hand in Winbox, which tenants do), and
 * its comment may be in a format `formatRouterExpiryComment` does not
 * recognise, which means the router's own script cannot read it either and
 * writing a date into it would expire nobody.
 *
 * ## Why the targets are absolute, and computed only once
 *
 * Both the new expiry and the new byte cap are computed here, stored in the
 * ledger, and only then sent to the router. They are absolute values, never
 * "whatever is there plus the plan", so the retry path, a replay, or a
 * resume all send the same two numbers and the customer cannot be topped up
 * twice for one payment. Computing them again on a resume would be wrong in
 * exactly that way: it would read the comment the first attempt already
 * extended.
 */
async function planExtension(args: {
  voucherId: string;
  tenantId: string;
  routerConfig: RouterConfig;
  previous: Voucher;
  plan: Plan;
  now: Date;
  deviceMac: string | null;
  buyer: { uid: string; email: string };
  reference: string;
  locationName: string;
  /** The tenant's house rules for what renewing means. */
  modes: RenewalModes;
}): Promise<LedgerIntent | null> {
  const { routerConfig, previous, plan, now, modes } = args;

  const found = await findHotspotUser(routerConfig, previous.username);
  if (!found.success || !found.data) return null;

  const routerUser = found.data;

  // Counted from the **router's** comment rather than our `expiresAt`: the
  // router enforces what the comment says, so that is what the customer
  // actually has left.
  //
  // The comment is wall-clock time on the router's clock, so it is read and
  // written with the router's own UTC offset (lib/router-clock.ts). Without
  // it the server's zone was used, which is UTC on the VPS: an extend still
  // came out right (read and write were wrong by the same hour), but a
  // `reset` expiry, which is a real instant (`now + duration`), was written
  // an hour early on a Lagos router.
  const [offset, tag] = await Promise.all([
    routerOffsetMinutes(routerConfig),
    routerReadsOffsetTags(routerConfig, plan.mikrotikProfile),
  ]);
  const runningUntil = parseRouterExpiryComment(routerUser.comment, offset);
  if (!runningUntil) return null;

  const expiresAt = renewalExpiry(runningUntil, now, plan, modes.expiry);
  const comment = formatRouterExpiryComment(expiresAt, routerUser.comment, offset, tag);
  if (!comment) return null;

  const previousLimitBytes = parseRouterLimitBytes(
    routerUser["limit-bytes-total"]
  );

  const dataLimitBytes = renewalDataLimitBytes(
    previousLimitBytes,
    plan.dataLimit,
    modes.data
  );

  // What the credential had spent, read before anything is written. Under
  // `data: "reset"` the counters are about to be zeroed and this is the
  // only place that figure survives; under `"carry"` it is still worth
  // keeping, because it is what the carried-over remainder was measured
  // against. Lifetime counters only - an open session is not folded into
  // them until it ends (docs/captive-portal.md), so this is a floor.
  const previousBytesIn = Number(routerUser["bytes-in"] ?? 0);
  const previousBytesOut = Number(routerUser["bytes-out"] ?? 0);
  const previousBytesUsed =
    Number.isFinite(previousBytesIn) && Number.isFinite(previousBytesOut)
      ? previousBytesIn + previousBytesOut
      : null;

  const voucherBase = {
    userId: args.buyer.uid,
    userEmail: args.buyer.email,
    planId: plan.id,
    planName: plan.name,
    locationId: previous.locationId,
    locationName: args.locationName,
    tenantId: args.tenantId,
    username: previous.username,
    password: previous.password,
    // Recorded when the renewal came through the portal, same as a first
    // purchase. It is also what keeps the portal's "welcome back, your plan
    // has ended" card off the screen of someone who just topped up: that
    // card is driven by the newest voucher for the device.
    // Falls back to the credential's own last known device. A renewal
    // bought from the ordinary storefront has no MAC to attribute, and
    // writing null would make the newest voucher for this code one with no
    // device - losing `lastVoucherForDevice`, the portal's "welcome back"
    // card and the plan's shared-device count for a customer who has
    // changed nothing about how they connect.
    deviceMac: args.deviceMac ?? previous.deviceMac ?? null,
    duration: plan.duration,
    dataLimit: plan.dataLimit || null,
    sharedUsers: plan.sharedUsers || null,
    dataLimitBytes,
    renewalOf: previous.id,
    // What this renewal did to the credential it took over, at the moment
    // it did it. The modes are copied in rather than looked up later: an
    // owner who switches a setting next month must not thereby change what
    // this renewal is recorded as having done. See `Voucher.renewal`.
    renewal: {
      expiryMode: modes.expiry,
      dataMode: modes.data,
      previousVoucherId: previous.id,
      previousExpiresAt: runningUntil,
      previousLimitBytes,
      previousBytesUsed,
    },
    reference: args.reference,
    retryCount: 0,
  };

  // The patch RouterOS gets. `limit-uptime` is sent only when the sweeper
  // has already clamped it, which it should not have for a voucher still
  // running - but the sweeper can fire between the read above and this
  // write, and a user left clamped at 1s cannot log in however far into the
  // future their comment says they are good for.
  const patch: Record<string, string> = {
    comment,
    "limit-bytes-total": String(dataLimitBytes ?? 0),
    // Re-applied every renewal, because this is the one moment we know the
    // plan and the credential are meant to agree. A tenant who edited the
    // plan's MikroTik profile since the first purchase would otherwise have
    // the new voucher document claiming the new speed and duration while
    // the router went on enforcing the old profile.
    profile: plan.mikrotikProfile,
  };
  if (routerUser["limit-uptime"] === "1s") {
    patch["limit-uptime"] = "0";
  }

  return {
    kind: "extend",
    voucherId: args.voucherId,
    username: previous.username,
    password: previous.password,
    previousVoucherId: previous.id,
    patch,
    // Under `data: "reset"` the cap above is the plan's own allowance,
    // which means nothing unless what the customer already spent is cleared
    // with it: RouterOS measures lifetime counters against that one number.
    resetCounters: modes.data === "reset",
    voucherBase,
    expiresAt,
    modes,
  };
}

function planSnapshot(plan: Plan): Ledger["plan"] {
  return {
    id: plan.id,
    name: plan.name,
    duration: plan.duration,
    dataLimit: plan.dataLimit ?? null,
    sharedUsers: plan.sharedUsers ?? null,
    mikrotikProfile: plan.mikrotikProfile,
    routerDurationValue: plan.routerDurationValue ?? null,
    routerDurationUnit: plan.routerDurationUnit ?? null,
  };
}

/**
 * The buyer's customer document for one sale, inside the caller's transaction:
 * the counters, the purchase stamp, and the checkout's seat decision
 * (lib/customer-seats.ts) in the same write as the stamp it is measured with.
 * A `seat` that is not a boolean (overflow billing off, a failed decision, an
 * older ledger) leaves the seat as it was. The checkout's hold is deleted
 * whenever there was a decision: it has done its job either way.
 *
 * Reads before it writes, so a caller may only write after it returns.
 */
export async function applyCustomerBookkeeping(
  tx: Tx,
  params: {
    tenantId: string;
    buyer: { uid: string; email: string };
    amountKobo: number;
    seat: boolean | null | undefined;
    /** The checkout's overflow decision, if overflow billing was on. */
    decision: OverflowDecision | null;
    /** The sale was charged at the overflow rate. */
    charged: boolean;
    /** The Lagos month the sale counts in, fixed when fulfilment began. */
    month?: string | null;
  }
): Promise<{ newlyActive: boolean }> {
  const { tenantId, buyer, amountKobo } = params;
  const [customer] = await tx
    .select({ lastPurchaseAt: customers.lastPurchaseAt })
    .from(customers)
    .where(and(eq(customers.tenantId, tenantId), eq(customers.uid, buyer.uid)))
    .for("update");

  const seat = typeof params.seat === "boolean" ? { seatHeld: params.seat } : {};
  if (params.decision) {
    await releaseSeatHold(tenantId, buyer.uid, tx);
    // Exactly once per sale, because this transaction is: the month's tally
    // is what the notice, the statement and the superadmin view read.
    await tallyOverflowSale(tx, tenantId, params.decision, params.charged, params.month ?? shadowMonth(new Date()));
  }

  const now = new Date();
  // An upsert, so a first sale racing another first sale by the same buyer
  // still counts both instead of failing one.
  await tx
    .insert(customers)
    .values({
      tenantId,
      uid: buyer.uid,
      email: buyer.email,
      totalVouchers: 1,
      totalSpent: amountKobo,
      joinedAt: now,
      lastPurchaseAt: now,
      ...seat,
    })
    .onConflictDoUpdate({
      target: [customers.tenantId, customers.uid],
      set: {
        totalVouchers: sql`${customers.totalVouchers} + 1`,
        totalSpent: sql`${customers.totalSpent} + ${amountKobo}`,
        lastPurchaseAt: now,
        ...seat,
      },
    });
  // Asked before this sale's stamp lands: only a buyer who was not
  // already counted can move the tenant closer to its limit.
  return {
    newlyActive: !isActiveCustomer(customer?.lastPurchaseAt ?? undefined, now),
  };
}

/* ------------------------------------------------- carrying it out */

function productionDeps(ledger: Ledger): RunnerDeps {
  const theLedger = eq(fulfilments.reference, ledger.reference);
  const { tenantId, plan, buyer, payment, intent } = ledger;
  const amountKobo = payment.amountKobo;
  // After the provider's fee when it is known by now (always, when the platform
  // bears it); otherwise the share as it was split, since the email cannot wait.
  const tenantShareKobo =
    payment.hasSplit && payment.tenantShareKobo !== null
      ? payment.tenantShareKobo - (payment.tenantFeeKobo ?? 0)
      : null;

  return {
    now: () => new Date(),

    markLedger: async (patch) => {
      await db().update(fulfilments).set(patch).where(theLedger);
    },

    // Bookkeeping only: the real enforcement of maxCustomers happens before
    // the checkout ever opens.
    applyBookkeeping: () =>
      db().transaction(async (tx) => {
        const [current] = await tx
          .select({ applied: fulfilments.bookkeepingApplied })
          .from(fulfilments)
          .where(theLedger)
          .for("update");
        if (current?.applied) return null;

        const result = await applyCustomerBookkeeping(tx, {
          tenantId,
          buyer,
          amountKobo,
          seat: ledger.seat,
          decision: ledger.overflowDecision ?? null,
          charged: ledger.payment.commissionBasis === "overflow",
          month: ledger.overflowMonth ?? null,
        });
        await tx.update(fulfilments).set({ bookkeepingApplied: true }).where(theLedger);
        return result;
      }),

    checkCustomerLimit: async () => {
      if (!ledger.tenantPlanId) return;
      const tenantPlan = await getBillingPlanById(ledger.tenantPlanId);
      const maxCustomers = tenantPlan?.limits.maxCustomers ?? null;
      if (maxCustomers === null) return;
      // Once per crossing, not once per customer: lib/customer-limit-notice.ts.
      await checkCustomerLimitNotice(tenantId, maxCustomers);
    },

    loadRouter: async () => {
      const data = await readRouterRow(tenantId, ledger.location.routerId);
      if (!data) return null;
      return routerPort({
        ip: data.routerIp,
        ...routerLogin(data),
      });
    },

    writeVoucher: async (voucherId, data) => {
      // Replaces a row an earlier attempt wrote, as set() did.
      const row = { ...data, id: voucherId, tenantId, createdAt: new Date() } as typeof vouchers.$inferInsert;
      const { id: _id, tenantId: _tenant, ...replace } = row;
      await db()
        .insert(vouchers)
        .values(row)
        .onConflictDoUpdate({ target: vouchers.id, set: replace });
    },

    // The old document stops being the live one. A distinct status rather
    // than an early "expired", because the voucher-expiry cron acts on
    // "active" and would otherwise either email "your access ends in an
    // hour" about a plan that was just topped up, or close it out on a date
    // that no longer applies.
    supersede: async (previousVoucherId, byVoucherId) => {
      await db()
        .update(vouchers)
        .set({ status: "superseded", supersededAt: new Date(), supersededBy: byVoucherId })
        .where(and(eq(vouchers.tenantId, tenantId), eq(vouchers.id, previousVoucherId)));
    },

    emitEvents: () =>
      emitVoucherEvents({
        tenantId,
        voucherId: intent.voucherId,
        type: !ledger.router?.ok
          ? "voucher.failed"
          : intent.kind === "extend"
            ? "voucher.renewed"
            : "voucher.issued",
        paymentDocId: paymentDocId(ledger.reference),
      }),

    createPayment: async (data, revenue) => {
      // One transaction: the platform's revenue entry exists exactly when
      // the payment does (docs/platform-revenue.md). Both are inserted only
      // if absent, so a payment an earlier attempt wrote is success, and its
      // entry is written now if that attempt ran before the ledger existed.
      await db().transaction(async (tx) => {
        await tx
          .insert(payments)
          .values({
            ...data,
            id: paymentDocId(ledger.reference),
            tenantId,
            createdAt: new Date(),
          } as typeof payments.$inferInsert)
          .onConflictDoNothing();
        if (revenue) {
          await tx
            .insert(platformRevenue)
            .values({ id: revenue.id, ...revenue.entry })
            .onConflictDoNothing();
        }
      });
    },

    // Both sides of a failed activation get told. The customer is owed an
    // explanation for money that left their account with nothing to show
    // for it, and the owner would otherwise only find out by happening to
    // open the Failed Queue.
    notify: {
      voucherPending: () =>
        notifyVoucherPending({
          tenantId,
          customerEmail: buyer.email,
          planName: plan.name,
          locationName: ledger.location.name,
          amountKobo,
          reference: ledger.reference,
        }),
      ownerVoucherFailed: (failureReason) =>
        notifyOwnerVoucherFailed({
          tenantId,
          customerEmail: buyer.email,
          planName: plan.name,
          locationName: ledger.location.name,
          failureReason,
          amountKobo,
        }),
      // The lasting copy of the credentials, and the one the portal buyer
      // needs most: the dialog shows them exactly once.
      voucherReady: () =>
        notifyVoucherReady({
          tenantId,
          customerEmail: buyer.email,
          planName: plan.name,
          locationName: ledger.location.name,
          username: intent.username,
          password: intent.password,
          duration: plan.duration,
          dataLimit: plan.dataLimit,
          sharedUsers: plan.sharedUsers,
          amountKobo,
          reference: ledger.reference,
        }),
      voucherRenewed: async () => {
        if (intent.kind !== "extend") return;
        await notifyVoucherRenewed({
          tenantId,
          customerEmail: buyer.email,
          planName: plan.name,
          locationName: ledger.location.name,
          username: intent.username,
          password: intent.password,
          duration: plan.duration,
          dataLimit: plan.dataLimit,
          sharedUsers: plan.sharedUsers,
          amountKobo,
          reference: ledger.reference,
          expiresAt: intent.expiresAt,
          modes: intent.modes,
        });
      },
      // `tenantShareKobo` is passed through as-is, null included. A sale
      // whose split is not known is unknown rather than zero - telling an owner they earned nothing
      // from a sale they did earn from is worse than telling them nothing.
      ownerVoucherSold: () =>
        notifyOwnerVoucherSold({
          tenantId,
          customerEmail: buyer.email,
          planName: plan.name,
          locationName: ledger.location.name,
          amountKobo,
          tenantShareKobo,
        }),
    },
  };
}

function routerPort(config: RouterConfig): RunnerRouter {
  return {
    find: (username) => findHotspotUser(config, username),
    create: (user) =>
      createHotspotUser(config, user),
    revive: (username, user) => reviveHotspotUser(config, username, user),
    update: (username, patch) => updateHotspotUser(config, username, patch),
    resetCounters: (username) => resetHotspotUserCounters(config, username),
    login: (args) => loginHotspotMac(config, args),
    deviceOnline: (mac) => isMacOnline(config, mac),
  };
}

/* ------------------------------------------------------- reviews */

/**
 * A charge that cleared and cannot be honoured automatically. Recorded once
 * per reference (the browser, the webhook and the cron will all arrive
 * here for the same charge) and emailed to the platform on the first
 * arrival only. `payment-reconcile` treats a reference with a review as
 * handled, rather than retrying it every fifteen minutes for a day.
 */
async function refuseForReview(
  status: number,
  review: {
    reference: string;
    tenantId: string;
    kind: PaymentReviewKind;
    detail: string;
    amountKobo: number;
    currency: string;
    chargedEmail: string;
    buyerUid: string;
    buyerEmail: string;
    planId: string;
    locationId: string;
    deviceMac: string | null;
  }
): Promise<FulfilResult> {
  console.error(
    `[fulfilment] ${review.reference} paid but not fulfilled: ${review.kind} (${review.detail})`
  );
  // Inserted only if absent: an earlier arrival already recorded it and
  // sent the email, and has nothing more to say.
  const recorded = await db()
    .insert(paymentReviews)
    .values({ ...review, createdAt: new Date(), resolvedAt: null, resolution: null })
    .onConflictDoNothing()
    .returning({ reference: paymentReviews.reference });
  if (recorded.length > 0) await notifyPlatformPaymentReview(review);
  return fail(status, REVIEW_MESSAGE, { state: "received" });
}

/* ------------------------------------------------------- helpers */

/**
 * A payment reference used as a payment's id (it was the Firestore document
 * id, and the copied rows keep it).
 *
 * References are generated by this app as `hs_<millis>_<suffix>`, which is
 * already id-safe, but a reference that ever arrives from elsewhere must not
 * be able to contain a `/` and address a different path.
 */
export function paymentDocId(reference: string): string {
  return reference.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 150);
}

/** A ledger's time, from a row (a Date) or from inside its JSON (a string). */
function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (value && typeof (value as { toDate?: unknown }).toDate === "function") {
    return (value as { toDate(): Date }).toDate();
  }
  return new Date(value as string | number);
}

function toDateOrNull(value: unknown): Date | null {
  return value === null || value === undefined ? null : toDate(value);
}

/** A ledger by its reference, locked until the transaction ends when given one. */
async function readLedger(reference: string, tx?: Tx): Promise<Ledger | null> {
  const query = (tx ?? db()).select().from(fulfilments).where(eq(fulfilments.reference, reference));
  const [row] = tx ? await query.for("update") : await query;
  return row ? ledgerFromData(reviveDates("fulfilments", row as Record<string, unknown>)) : null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function ledgerFromData(data: Record<string, any>): Ledger {
  const intent = data.intent as LedgerIntent;
  return {
    ...(data as Ledger),
    leaseUntil: toDate(data.leaseUntil),
    activatedExpiresAt: toDateOrNull(data.activatedExpiresAt),
    notifiedAt: toDateOrNull(data.notifiedAt),
    intent:
      intent.kind === "extend"
        ? { ...intent, expiresAt: toDate(intent.expiresAt) }
        : intent,
  };
}

/**
 * Reads a voucher's credentials back for a caller replaying a sale made
 * before the ledger existed. Returns nothing rather than throwing: the
 * payment is already recorded, and failing here must not turn a successful
 * purchase into an error the buyer sees.
 */
async function readVoucherCredentials(
  tenantId: string,
  voucherId: string | undefined
): Promise<{ username?: string; password?: string }> {
  if (!voucherId) return {};
  try {
    const data = await readVoucherRow(tenantId, voucherId);
    if (!data) return {};
    return { username: data.username, password: data.password };
  } catch (error) {
    console.error("Failed to re-read voucher credentials:", error);
    return {};
  }
}

/**
 * The username and password a reused login keeps.
 *
 * The name is settled already - `resolveVoucherAction` chose it. This only
 * has to decide which password goes with it, and the answer is always "the
 * one that already goes with it", because the point of reusing a login is
 * that the customer does not have to learn anything new. Their profile
 * credential wins when the name is that one; otherwise the old voucher's
 * own password carries over.
 *
 * A past voucher with no password on record falls back to a generated one
 * under the same name, which is the only case here where the customer has
 * to read something off an email again.
 */
function reusedCredentials(
  action: Extract<VoucherAction, { kind: "revive" }>,
  credential: VoucherCredential | null,
  plan: Plan
): { username: string; password: string; reused: boolean } {
  const saved =
    credential &&
    routerUsernameFor(credential.handle, credential.suffix) === action.username
      ? credential.password
      : null;

  return {
    username: action.username,
    password:
      saved ??
      action.previous?.password ??
      generateVoucherCredentials(plan.sameCredentials ?? true).password,
    reused: true,
  };
}
