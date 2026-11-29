/**
 * Overflow billing's rules, pure, so `npm run test:overflow-classify` covers
 * every edge without Firestore. The plan and its reasons are in
 * docs/plans/overflow-billing.md; the reads and writes are in
 * lib/customer-seats.ts.
 *
 * ## Seats
 *
 * A tenant's first `maxCustomers` customers in the 30-day window each hold a
 * seat (`TenantCustomer.seatHeld`). A sale by a seat holder is within the
 * limit. A buyer without a seat takes a free one if there is one; if there is
 * none, the sale is beyond the limit: "overflow". A seat counts only while its
 * holder's `lastPurchaseAt` is inside the window, so it frees itself, and the
 * next buyer to check out takes it.
 *
 * Between checkout and payment a seat is held (`seatHolds/{uid}`, for the
 * checkout window), not taken: taking it means writing a `TenantCustomer`, and
 * having one of those is what exempts a buyer from the limit, so writing it
 * before they pay would let anyone past a full tenant by abandoning a checkout.
 *
 * ## The rate
 *
 * The plan's `overflowFeePercent`. Null is a hard cap: the sale is still
 * recorded as beyond the limit, with no rate. A free plan never has overflow
 * (decision 6 in the plan): its sales are always at the plan rate.
 */

import { isActiveCustomer } from "@/lib/active-customers";

/** How long a held seat lasts: the checkout window (lib/pending-purchases.ts). */
export const SEAT_HOLD_MS = 30 * 60 * 1000;

/**
 * How close to the limit the claim takes the per-tenant lock. Further away,
 * there is room whatever a burst of buyers does in the moment between counting
 * and writing, so the lock, which Firestore lets one document write about
 * once a second, would only queue a busy tenant's buyers behind each other.
 */
export const SEAT_LOCK_MARGIN = 20;

export type OverflowBasis = "plan" | "overflow";

/**
 * What the checkout decided about one buyer. `keep`: they already hold a seat
 * (or a live hold). `take`: a free seat is held for them. `none`: no seat
 * (beyond the limit, or the claim failed).
 */
export type SeatOutcome = "keep" | "take" | "none";

export interface SaleClassification {
  basis: OverflowBasis;
  seat: SeatOutcome;
  /** The overflow rate, for a sale beyond the limit on a plan that has one. */
  feePercent: number | null;
}

export function holdsLiveSeat(
  customer: { seatHeld?: boolean; lastPurchaseAt?: Date | null } | null,
  now: Date
): boolean {
  return customer?.seatHeld === true && isActiveCustomer(customer.lastPurchaseAt ?? null, now);
}

/**
 * Within the limit or beyond it, and what happens to the buyer's seat.
 * `seatsTaken` counts live seats and live holds of every other buyer.
 */
export function classifySale(input: {
  /** `maxCustomers`. Null is unlimited, never zero. */
  limit: number | null;
  /** The plan has no fee at all: never overflow. */
  freePlan: boolean;
  overflowFeePercent: number | null;
  buyerHasSeat: boolean;
  seatsTaken: number;
}): SaleClassification {
  if (input.limit === null) return { basis: "plan", seat: "none", feePercent: null };
  if (input.buyerHasSeat) return { basis: "plan", seat: "keep", feePercent: null };
  if (input.seatsTaken < input.limit) return { basis: "plan", seat: "take", feePercent: null };
  if (input.freePlan) return { basis: "plan", seat: "none", feePercent: null };
  return { basis: "overflow", seat: "none", feePercent: input.overflowFeePercent };
}

/** Whether a claim at this count needs the per-tenant lock. */
export function needsSeatLock(seatsTaken: number, limit: number): boolean {
  return seatsTaken >= limit - SEAT_LOCK_MARGIN;
}

/** What an overflow sale would pay the platform at its rate. Null with no rate. */
export function overflowCommissionKobo(priceKobo: number, feePercent: number | null): number | null {
  if (feePercent === null) return null;
  return Math.round((priceKobo * feePercent) / 100);
}

/**
 * The value fulfilment writes to `TenantCustomer.seatHeld`, or null to leave
 * it as it is. A sale beyond the limit writes false: the buyer's stamp is about
 * to move into the window, and a stale `true` from a seat they let lapse would
 * otherwise count them as a seat they were never given.
 */
export function seatAfterSale(seat: SeatOutcome, failed: boolean): boolean | null {
  if (failed) return null;
  return seat === "none" ? false : true;
}

/**
 * The overflow plan's floor for any plan's `overflowFeePercent`: the highest
 * rate among the active pay-as-you-earn plans (no monthly fee, a commission).
 * Below it, a cheap plan plus overflow undercuts PAYE for nearly everyone.
 */
export function overflowRateFloor(
  plans: Array<{ id: string; active: boolean; monthlyFee: number; platformFeePercent: number; billingModel: string }>,
  excludeId?: string
): number {
  let floor = 0;
  for (const p of plans) {
    if (p.id === excludeId || !p.active || p.billingModel === "free") continue;
    if (p.monthlyFee === 0 && p.platformFeePercent > 0) floor = Math.max(floor, p.platformFeePercent);
  }
  return floor;
}

/** Why a plan's overflow rate is refused, or null when it is fine. */
export function overflowRateProblem(input: {
  overflowFeePercent: number | null;
  billingModel: string;
  floor: number;
}): string | null {
  if (input.overflowFeePercent === null) return null;
  if (input.billingModel === "free") return "A free plan cannot have an overflow fee: it keeps its hard cap.";
  if (input.overflowFeePercent < input.floor) {
    return `The overflow fee can't be below the pay-as-you-earn rate (${input.floor}%), or this plan plus overflow would cost less than PAYE.`;
  }
  return null;
}

/**
 * Who gets a seat when seats are first given out (`npm run seats:backfill`):
 * the customers active now, earliest to join first, up to the limit. The
 * rest of the active customers hold none, so from then on they are the ones
 * beyond the limit.
 */
export function assignInitialSeats(
  active: Array<{ uid: string; joinedAt: Date | null }>,
  limit: number
): Set<string> {
  const ordered = [...active].sort((a, b) => {
    const at = a.joinedAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
    const bt = b.joinedAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
    return at - bt || a.uid.localeCompare(b.uid);
  });
  return new Set(ordered.slice(0, Math.max(0, limit)).map((c) => c.uid));
}
