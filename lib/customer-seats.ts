/**
 * Customer-limit seats: deciding at checkout whether a buyer is within their
 * tenant's `maxCustomers` or beyond it, and holding a seat for them until they
 * pay. The rules are pure, in lib/overflow.ts; this is the Firestore half.
 *
 * ## Shadow only, for now
 *
 * Phase 2 of docs/plans/overflow-billing.md. While
 * `PlatformConfig.overflowBilling` is "shadow" the decision is made and
 * recorded (`pendingPurchases`, then the `Payment`) and seats are claimed, but
 * the split is never changed and the customer limit is enforced exactly as
 * before (lib/purchase-eligibility.ts). "off" reads and writes nothing.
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
  needsSeatLock,
  overflowCommissionKobo,
  seatAfterSale,
  SEAT_HOLD_MS,
  type OverflowBasis,
  type SaleClassification,
  type SeatOutcome,
} from "@/lib/overflow";
import type { BillingPlan, TenantCustomer } from "@/types/schemas";

/** What one checkout decided, as stored on its pending purchase and payment. */
export interface ShadowOverflow {
  mode: "shadow";
  basis: OverflowBasis;
  seat: SeatOutcome;
  /** What fulfilment writes to `TenantCustomer.seatHeld`; null leaves it. */
  seatAfter: boolean | null;
  /** The plan's `maxCustomers` when decided. */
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
 * The checkout's decision for one buyer, or null when overflow billing is off
 * or the plan has no customer limit (nothing to count against). Never throws.
 */
export async function decideOverflow(input: {
  tenantId: string;
  billingPlan: BillingPlan | null;
  /** The buyer's customer document at this tenant, as eligibility read it. */
  customer: TenantCustomer | null;
  uid: string;
  priceKobo: number;
  intent: "reuse" | "fresh";
  now?: Date;
}): Promise<ShadowOverflow | null> {
  const now = input.now ?? new Date();
  const limit = input.billingPlan?.limits.maxCustomers ?? null;
  const failure: ShadowOverflow = {
    mode: "shadow",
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
    const config = await getPlatformConfig();
    if (config.overflowBilling === "off") return null;
    if (!input.billingPlan || limit === null) return null;

    const plan = input.billingPlan;
    const rules = {
      limit,
      freePlan: plan.billingModel === "free",
      overflowFeePercent: plan.overflowFeePercent ?? null,
    };
    const result = (c: SaleClassification, seatsTaken: number | null): ShadowOverflow => ({
      mode: "shadow",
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
 * Counts a buyer turned away by a full tenant, in shadow mode: the overflow
 * demand a hard cap never shows as sales. Fire-and-forget at the call site,
 * so it never slows or fails the refusal.
 */
export async function countShadowRefusal(tenantId: string, now: Date = new Date()): Promise<void> {
  try {
    const config = await getPlatformConfig();
    if (config.overflowBilling === "off") return;
    await adminDb
      .collection(TENANT_COLLECTIONS.overflowShadow(tenantId))
      .doc(shadowMonth(now))
      .set({ refusals: FieldValue.increment(1), updatedAt: now }, { merge: true });
  } catch (error) {
    console.error(`[overflow] refusal not counted for ${tenantId}:`, error);
  }
}
