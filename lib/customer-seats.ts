/**
 * Customer-limit seats: deciding at checkout whether a buyer is within their
 * tenant's `maxCustomers` or beyond it, and holding a seat for them until they
 * pay. The rules are pure, in lib/overflow.ts; this is the Firestore half.
 *
 * ## Recorded always, charged only when live
 *
 * docs/billing-and-payments.md, "Overflow billing". With `PlatformConfig.overflowBilling` on,
 * every checkout is decided and the decision recorded (`pendingPurchases`,
 * then the `Payment`) and seats are claimed. Only a tenant whose state is
 * "live" (`tenantOverflowState`) has a sale beyond the limit charged at the
 * overflow rate (`chargedCommission`); in every other state the split is the
 * plan's. "off" reads and writes nothing.
 *
 * ## It never refuses and never overcharges
 *
 * `decideOverflow` never throws. Anything that goes wrong, a lost race for
 * the lock included, is logged and recorded as `failed`: the sale is at the
 * plan rate and the buyer's seat is left as it was. In the tenant's favour,
 * because undercharging is a few naira and overcharging is a dispute.
 *
 * ## The lock, only near the limit
 *
 * Far from the limit there is room whatever a burst of buyers does between
 * counting and writing, so the hold is written straight away. Within
 * `SEAT_LOCK_MARGIN` of it, the count and the hold happen inside the
 * per-tenant lock transaction every other "at most N" create uses
 * (lib/tenant-capacity.ts), so the last seat goes to exactly one buyer.
 */

import { FieldValue } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase-admin";
import { TENANT_COLLECTIONS } from "@/lib/firebase-collections";
import { activeCustomerWindowStart } from "@/lib/active-customers";
import { createWithinCapacity } from "@/lib/tenant-capacity";
import { getPlatformConfig } from "@/lib/platform-config";
import { DISPLAY_TIME_ZONE } from "@/lib/utils";
import {
  classifySale,
  holdsLiveSeat,
  isPayePlan,
  overflowRate,
  parseOverflowTerms,
  sellsBeyondLimit,
  tenantOverflowState,
  type TenantOverflowState,
  needsSeatLock,
  overflowCommissionKobo,
  seatAfterSale,
  SEAT_HOLD_MS,
  type OverflowBasis,
  type SaleClassification,
  type SeatOutcome,
} from "@/lib/overflow";
import { getBillingPlanById } from "@/lib/billing-plans";
export { chargedCommission } from "@/lib/overflow";
import { parseScheduledPlanChange } from "@/lib/plan-change";
import type { BillingPlan, TenantCustomer } from "@/types/schemas";

/** What one checkout decided, as stored on its pending purchase and payment. */
export interface OverflowDecision {
  /** The tenant's state when decided. Only "live" charges (`chargedCommission`). */
  mode: Exclude<TenantOverflowState, "off">;
  basis: OverflowBasis;
  seat: SeatOutcome;
  /** What fulfilment writes to `TenantCustomer.seatHeld`; null leaves it. */
  seatAfter: boolean | null;
  /** The limit seats were measured against when decided. */
  limit: number | null;
  /** Other buyers' live seats and holds, when they were counted. */
  seatsTaken: number | null;
  feePercent: number | null;
  /** What an overflow sale would have paid the platform at its rate. */
  wouldBeCommissionKobo: number | null;
  /** "fresh" is a code bought for somebody else: watched, because one account can buy for many. */
  intent: "reuse" | "fresh";
  /** The decision could not be made: sold at the plan rate, seat left alone. */
  failed: boolean;
}

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (value && typeof (value as { toDate?: unknown }).toDate === "function") {
    return (value as { toDate(): Date }).toDate();
  }
  return null;
}

/** Live seats, and live holds. Both are what the limit is measured against. */
function seatQueries(tenantId: string, now: Date) {
  return {
    seats: adminDb
      .collection(TENANT_COLLECTIONS.customers(tenantId))
      .where("seatHeld", "==", true)
      .where("lastPurchaseAt", ">=", activeCustomerWindowStart(now)),
    holds: adminDb.collection(TENANT_COLLECTIONS.seatHolds(tenantId)).where("expiresAt", ">", now),
  };
}

/** How many seats are taken: live seats plus live holds. */
export async function countSeatsTaken(tenantId: string, now: Date = new Date()): Promise<number> {
  const { seats, holds } = seatQueries(tenantId, now);
  const [s, h] = await Promise.all([seats.count().get(), holds.count().get()]);
  return s.data().count + h.data().count;
}

export function seatHoldRef(tenantId: string, uid: string) {
  return adminDb.collection(TENANT_COLLECTIONS.seatHolds(tenantId)).doc(uid);
}

/**
 * Where a tenant's overflow stands for one checkout: their state
 * (`tenantOverflowState`), the limit seats are measured against and the rate
 * an overflow sale is at. Null when overflow billing is off or there is no
 * customer limit to count against.
 *
 * Once a tenant sells beyond the limit (live, or suspended), the limit and
 * rate are their own terms, as they were told, never the plan's live values
 * (a plan edit must not reprice them). While a cheaper move is booked, the
 * rate is the lower of theirs and the booked plan's commission (overflow
 * decision D7). Before that,
 * in shadow or at a hard cap, the plan's live values are used: nothing is
 * charged at them, and the limit is the one eligibility enforces.
 */
export interface OverflowContext {
  state: Exclude<TenantOverflowState, "off">;
  limit: number;
  rate: number | null;
  freePlan: boolean;
}

export async function resolveOverflowContext(input: {
  /** The tenant document's `overflow` and `scheduledPlanChange`, as stored. */
  tenant: { overflow?: unknown; scheduledPlanChange?: unknown; platformFeePercent?: unknown };
  billingPlan: BillingPlan | null;
  now?: Date;
}): Promise<OverflowContext | null> {
  const now = input.now ?? new Date();
  const config = await getPlatformConfig();
  const terms = parseOverflowTerms(input.tenant.overflow);
  const planRate = typeof input.tenant.platformFeePercent === "number" ? input.tenant.platformFeePercent : 0;
  const state = tenantOverflowState({ platform: config.overflowBilling, terms, now });
  if (state === "off" || !input.billingPlan) return null;
  const freePlan = input.billingPlan.billingModel === "free";

  if (sellsBeyondLimit(state) && terms && terms.maxCustomers !== null && terms.feePercent !== null) {
    const booked = parseScheduledPlanChange(input.tenant.scheduledPlanChange);
    const bookedPlan = booked ? await getBillingPlanById(booked.planId) : null;
    const bookedPlanRate = bookedPlan && isPayePlan(bookedPlan) ? bookedPlan.platformFeePercent : null;
    return {
      state,
      limit: terms.maxCustomers,
      rate: overflowRate({ termsRate: terms.feePercent, bookedPlanRate, planRate }),
      freePlan,
    };
  }

  const limit = input.billingPlan.limits.maxCustomers;
  if (limit === null) return null;
  return { state, limit, rate: input.billingPlan.overflowFeePercent ?? null, freePlan };
}

/**
 * The checkout's decision for one buyer. Never throws: a failure is recorded
 * as `failed`, at the plan rate, with the seat left alone.
 */
export async function decideOverflow(input: {
  tenantId: string;
  context: OverflowContext;
  /** The buyer's customer document at this tenant, as eligibility read it. */
  customer: TenantCustomer | null;
  uid: string;
  priceKobo: number;
  intent: "reuse" | "fresh";
  now?: Date;
}): Promise<OverflowDecision> {
  const now = input.now ?? new Date();
  const { context } = input;
  const limit = context.limit;
  const failure: OverflowDecision = {
    mode: context.state,
    basis: "plan",
    seat: "none",
    seatAfter: null,
    limit,
    seatsTaken: null,
    feePercent: null,
    wouldBeCommissionKobo: null,
    intent: input.intent,
    failed: true,
  };

  try {
    const rules = { limit, freePlan: context.freePlan, overflowFeePercent: context.rate };
    const result = (c: SaleClassification, seatsTaken: number | null): OverflowDecision => ({
      mode: context.state,
      basis: c.basis,
      seat: c.seat,
      seatAfter: seatAfterSale(c.seat, false),
      limit,
      seatsTaken,
      feePercent: c.feePercent,
      wouldBeCommissionKobo: c.basis === "overflow" ? overflowCommissionKobo(input.priceKobo, c.feePercent) : null,
      intent: input.intent,
      failed: false,
    });

    // A repeat customer holding a live seat: no reads at all.
    if (holdsLiveSeat(input.customer, now)) {
      return result(classifySale({ ...rules, buyerHasSeat: true, seatsTaken: 0 }), null);
    }

    // A second checkout by a buyer whose first is still open keeps that hold.
    const holdRef = seatHoldRef(input.tenantId, input.uid);
    const existing = await holdRef.get();
    const heldUntil = toDate(existing.data()?.expiresAt);
    if (heldUntil && heldUntil.getTime() > now.getTime()) {
      return result(classifySale({ ...rules, buyerHasSeat: true, seatsTaken: 0 }), null);
    }

    const hold = { uid: input.uid, expiresAt: new Date(now.getTime() + SEAT_HOLD_MS), createdAt: now };
    const counted = await countSeatsTaken(input.tenantId, now);

    if (!needsSeatLock(counted, limit)) {
      const c = classifySale({ ...rules, buyerHasSeat: false, seatsTaken: counted });
      if (c.seat === "take") await holdRef.set(hold);
      return result(c, counted);
    }

    // Near the limit: counted again inside the lock, so two buyers cannot both
    // take the last seat. A full tenant is not a refusal here, only overflow.
    let inLock: { c: SaleClassification; taken: number } | null = null;
    await createWithinCapacity({
      tenantId: input.tenantId,
      resource: "customerSeats",
      checks: [],
      extra: async (tx) => {
        const { seats, holds } = seatQueries(input.tenantId, now);
        const [s, h] = await Promise.all([tx.get(seats.count()), tx.get(holds.count())]);
        const taken = s.data().count + h.data().count;
        inLock = { c: classifySale({ ...rules, buyerHasSeat: false, seatsTaken: taken }), taken };
      },
      write: (tx) => {
        if (inLock?.c.seat === "take") tx.set(holdRef, hold);
      },
    });
    if (!inLock) return failure;
    const decided = inLock as { c: SaleClassification; taken: number };
    return result(decided.c, decided.taken);
  } catch (error) {
    console.error(`[overflow] could not decide a seat for ${input.uid} at ${input.tenantId}; sold at the plan rate:`, error);
    return failure;
  }
}

/** The Lagos month a tally belongs to, as `YYYY-MM`. */
export function shadowMonth(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: DISPLAY_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const year = parts.find((p) => p.type === "year")?.value ?? "0000";
  const month = parts.find((p) => p.type === "month")?.value ?? "00";
  return `${year}-${month}`;
}

/**
 * One tenant's overflow month (`overflowMonths/{YYYY-MM}`, Lagos time):
 *
 *  - `refusals`: brand-new buyers a hard cap turned away;
 *  - `shadowSales`, `shadowCommissionKobo`: sales beyond the limit recorded
 *    but not charged (shadow, suspended, hard cap), and what they would have
 *    paid;
 *  - `overflowSales`, `overflowCommissionKobo`: sales beyond the limit
 *    charged at the overflow rate;
 *  - `freshSales`: codes bought for somebody else, watched because one
 *    account can buy for many (overflow decision D1);
 *  - `statementSentAt`: the monthly statement was sent for it.
 *
 * Written by fulfilment's bookkeeping transaction, which runs exactly once per
 * sale, so the counters are exact. The notice, the statement and the
 * superadmin view read these rather than every payment of the month.
 */
export function overflowMonthRef(tenantId: string, month: string) {
  return adminDb.collection(TENANT_COLLECTIONS.overflowMonths(tenantId)).doc(month);
}

/** Adds one sale to its month's tally, inside fulfilment's bookkeeping transaction. */
export function tallyOverflowSale(
  tx: FirebaseFirestore.Transaction,
  tenantId: string,
  decision: OverflowDecision,
  charged: boolean,
  /** `YYYY-MM`, fixed when fulfilment began (`Ledger.overflowMonth`). */
  month: string
): void {
  const now = new Date();
  const counters: Record<string, unknown> = {};
  if (decision.basis === "overflow") {
    const kobo = decision.wouldBeCommissionKobo ?? 0;
    if (charged) {
      counters.overflowSales = FieldValue.increment(1);
      counters.overflowCommissionKobo = FieldValue.increment(kobo);
      // The rates actually charged this month, for the statement: the
      // tenant's terms today may not be the ones in force then.
      if (decision.feePercent !== null) counters.ratesCharged = FieldValue.arrayUnion(decision.feePercent);
    } else {
      counters.shadowSales = FieldValue.increment(1);
      counters.shadowCommissionKobo = FieldValue.increment(kobo);
    }
  }
  if (decision.intent === "fresh") counters.freshSales = FieldValue.increment(1);
  if (Object.keys(counters).length === 0) return;
  tx.set(overflowMonthRef(tenantId, month), { ...counters, updatedAt: now }, { merge: true });
}

/**
 * Counts a buyer turned away by a full tenant: the overflow demand a hard cap
 * never shows as sales. Fire-and-forget at the call site, so it never slows
 * or fails the refusal.
 */
export async function countShadowRefusal(tenantId: string, now: Date = new Date()): Promise<void> {
  try {
    const config = await getPlatformConfig();
    if (config.overflowBilling === "off") return;
    await adminDb
      .collection(TENANT_COLLECTIONS.overflowMonths(tenantId))
      .doc(shadowMonth(now))
      .set({ refusals: FieldValue.increment(1), updatedAt: now }, { merge: true });
  } catch (error) {
    console.error(`[overflow] refusal not counted for ${tenantId}:`, error);
  }
}
