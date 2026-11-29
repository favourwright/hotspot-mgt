/**
 * Overflow billing's rules, pure, so `npm run test:overflow-classify` covers
 * every edge without Firestore. The plan and its reasons are in
 * docs/billing-and-payments.md, "Overflow billing"; the reads and writes are in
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
 * (overflow decision D6): its sales are always at the plan rate.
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

/* ------------------------------------------------------------ terms */

/**
 * The version of the overflow terms a tenant is held to, recorded with every
 * acceptance (`billingTermsLog`). Bump it when what a tenant is told changes.
 */
export const OVERFLOW_TERMS_VERSION = "2026-11-29";

/** The owner's choice at the limit: keep selling with overflow, or turn new customers away. */
export type OverflowMode = "overflow" | "hard_cap";

/**
 * What one tenant is held to (`Tenant.overflow`), snapshotted when they were
 * told: the rate and the limit, so a later edit of their plan cannot change
 * what they pay. Null until the tenant is given terms: by the notice
 * (lib/overflow-notice.ts), or by signing up on a plan that offers overflow.
 */
export interface TenantOverflowTerms {
  mode: OverflowMode;
  /** Null: the plan has no overflow fee, so this tenant is a hard cap whatever `mode` says. */
  feePercent: number | null;
  maxCustomers: number | null;
  termsVersion: string;
  /** When charging may begin. Null: told nothing yet. */
  startsAt: Date | null;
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

export function parseOverflowTerms(value: unknown): TenantOverflowTerms | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (v.mode !== "overflow" && v.mode !== "hard_cap") return null;
  return {
    mode: v.mode,
    feePercent: typeof v.feePercent === "number" ? v.feePercent : null,
    maxCustomers: typeof v.maxCustomers === "number" ? v.maxCustomers : null,
    termsVersion: typeof v.termsVersion === "string" ? v.termsVersion : "",
    startsAt: asDate(v.startsAt),
  };
}

/**
 * The platform switch's values, including the ones the next phase adds:
 * "live" charges, "suspended" sells everything at the plan rate without
 * returning anyone to a hard cap. All four are set at /superadmin/config.
 */
export type PlatformOverflowMode = "off" | "shadow" | "live" | "suspended";

/**
 * How overflow applies to one tenant right now.
 *
 *  - `off`: nothing about seats is read or written.
 *  - `shadow`: recorded, never charged; the customer limit refuses as before.
 *  - `suspended`: the platform stopped charging: sold at the plan rate, and
 *    nobody is returned to a hard cap.
 *  - `hard_cap`: this tenant turns new customers away at the limit, by choice
 *    or because their plan has no overflow fee.
 *  - `live`: customers beyond the limit are sold to, at `feePercent`.
 *
 * "live" for the platform is only "live" for a tenant once their `startsAt`
 * has passed; before it, they are still in shadow, so a tenant is never
 * charged before the date they were told.
 */
export type TenantOverflowState = "off" | "shadow" | "suspended" | "hard_cap" | "live";

export function tenantOverflowState(input: {
  platform: PlatformOverflowMode;
  terms: TenantOverflowTerms | null;
  now: Date;
}): TenantOverflowState {
  const { platform, terms, now } = input;
  if (platform === "off" || platform === "shadow") return platform;
  if (!terms || !terms.startsAt || terms.startsAt.getTime() > now.getTime()) return "shadow";
  if (terms.mode === "hard_cap" || terms.feePercent === null || terms.maxCustomers === null) return "hard_cap";
  // Suspended keeps selling to a tenant's overflow customers at the plan
  // rate, so nobody who relied on overflow is turned back into a hard cap
  // overnight; a tenant who chose the hard cap keeps it.
  return platform === "suspended" ? "suspended" : "live";
}

/** Whether a tenant in this state sells to new customers beyond the limit instead of turning them away. */
export function sellsBeyondLimit(state: TenantOverflowState): boolean {
  return state === "live" || state === "suspended";
}

/** Days between the overflow notice and the date charging may begin for that tenant. */
export const OVERFLOW_NOTICE_DAYS = 30;

/**
 * The rate an overflow sale is charged at: the tenant's own, unless they have
 * booked a move to a plan with a lower commission (PAYE, usually), in which
 * case that one while they wait (overflow decision D7). Never more than
 * they would pay on the plan they chose to move to.
 */
export function overflowRate(input: {
  termsRate: number;
  /** The booked plan's commission, only when that plan is PAYE (`isPayePlan`); otherwise null. */
  bookedPlanRate: number | null;
  /** The tenant's own plan commission: an overflow sale never costs less than a normal one. */
  planRate: number;
}): number {
  const capped = input.bookedPlanRate === null ? input.termsRate : Math.min(input.termsRate, input.bookedPlanRate);
  return Math.max(capped, input.planRate);
}

/**
 * A pay-as-you-earn plan: no monthly fee, a commission, and not the free plan.
 * The same definition the overflow rate floor uses (`overflowRateFloor`). A
 * free plan has no monthly fee either, and taking it for PAYE once let a booked
 * move to it drop the overflow rate to 0%.
 */
export function isPayePlan(plan: { monthlyFee: number; platformFeePercent: number; billingModel: string }): boolean {
  return plan.billingModel !== "free" && plan.monthlyFee === 0 && plan.platformFeePercent > 0;
}

/**
 * The plan an upgrade note compares with: the cheapest active, non-free plan
 * that costs more than the tenant's and allows more customers (or unlimited).
 * Null when there is none.
 */
export function nextPlanUp<
  P extends { id: string; active: boolean; billingModel: string; monthlyFee: number; limits: { maxCustomers: number | null } },
>(plans: P[], current: { id: string; monthlyFee: number; limits: { maxCustomers: number | null } }): P | null {
  const currentLimit = current.limits.maxCustomers;
  if (currentLimit === null) return null;
  const bigger = plans.filter(
    (p) =>
      p.id !== current.id &&
      p.active &&
      p.billingModel !== "free" &&
      p.monthlyFee > current.monthlyFee &&
      (p.limits.maxCustomers === null || p.limits.maxCustomers > currentLimit)
  );
  bigger.sort((a, b) => a.monthlyFee - b.monthlyFee);
  return bigger[0] ?? null;
}

/**
 * The terms after a move to another plan: the new plan's rate and limit, the
 * tenant's choice and start date kept. Moving plan is accepting its terms,
 * which the plan card states, so it is logged as an acceptance.
 */
export function termsAfterPlanChange(
  terms: TenantOverflowTerms,
  plan: { overflowFeePercent: number | null; billingModel: string; limits: { maxCustomers: number | null } }
): TenantOverflowTerms {
  return {
    ...terms,
    feePercent: plan.billingModel === "free" ? null : plan.overflowFeePercent,
    maxCustomers: plan.limits.maxCustomers,
    termsVersion: OVERFLOW_TERMS_VERSION,
  };
}

/** How a tenant can still sell to new customers at a hard cap: generated codes, as far as they have them. */
export type GenerationOption = "generate" | "buy_credits" | "addon";

/**
 * One sentence for a tenant at a hard cap, pointing at generated codes, which
 * never count against the customer limit (docs/voucher-generation.md). Emails
 * cannot branch, so the call site picks the sentence that is true.
 */
export function generatedCodesNote(option: GenerationOption): string {
  if (option === "generate") {
    return "Codes you generate and sell for cash still work for new customers, because they do not count against this limit.";
  }
  if (option === "buy_credits") {
    return "Generated codes still work for new customers, because they do not count against this limit. You have none left this cycle: buy credits to generate more.";
  }
  return "Generated codes, sold for cash, do not count against this limit. The Voucher Generation addon lets you print them for new customers.";
}

/** When charging begins, only while that is still ahead; null once it has begun or when unset. */
export function startsAtIfAhead(terms: TenantOverflowTerms | null, now: Date = new Date()): Date | null {
  return terms?.startsAt && terms.startsAt.getTime() > now.getTime() ? terms.startsAt : null;
}

/* ------------------------------------------------------------ what tenants are told */

function naira(kobo: number): string {
  return `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * The notice's sentence about the tenant's own recent numbers, from the
 * shadow phase. Says what it would have cost, and how many people a hard cap
 * turned away, so the choice is made on their numbers, not ours.
 */
export function shadowSummaryNote(input: {
  periodLabel: string;
  overflowSales: number;
  wouldBeCommissionKobo: number;
  refusals: number;
  feePercent: number;
}): string {
  const turned =
    input.refusals > 0
      ? ` ${input.refusals} new ${input.refusals === 1 ? "customer was" : "customers were"} turned away before they could pay.`
      : "";
  if (input.overflowSales === 0) {
    return `In ${input.periodLabel}, no sales came from customers beyond your limit.${turned}`;
  }
  return (
    `In ${input.periodLabel}, ${input.overflowSales} ${input.overflowSales === 1 ? "sale" : "sales"} came from customers beyond your limit. ` +
    `At ${input.feePercent}%, that would have been ${naira(input.wouldBeCommissionKobo)}.${turned}`
  );
}

/**
 * The comparison with the next plan up, for the notice and the statement.
 * Null-safe: with no bigger plan there is still a true sentence to say.
 */
export function upgradeNote(input: {
  overflowCommissionKobo: number;
  next: { name: string; monthlyFee: number; extraFeeKobo: number } | null;
}): string {
  if (!input.next) return "You only pay this while you are over your limit, and only on those customers' sales.";
  if (input.overflowCommissionKobo > input.next.extraFeeKobo) {
    return `That is more than moving to ${input.next.name} would cost (${naira(input.next.extraFeeKobo)} a month more), which would cover these customers with no overflow fee.`;
  }
  return `Moving to ${input.next.name} costs ${naira(input.next.extraFeeKobo)} a month more and covers more customers with no overflow fee.`;
}

/* ------------------------------------------------------------ months and charging */

/** `YYYY-MM` in Lagos for `now` and the month before, and how to say the start of that one. */
export function lagosMonths(now: Date): { current: string; previous: string; sinceLabel: string } {
  const fmt = (d: Date, opts: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Lagos", ...opts }).format(d);
  const year = Number(fmt(now, { year: "numeric" }));
  const month = Number(fmt(now, { month: "numeric" }));
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const pad = (n: number) => String(n).padStart(2, "0");
  const monthName = new Intl.DateTimeFormat("en-GB", { month: "long", timeZone: "UTC" }).format(
    new Date(Date.UTC(prevYear, prevMonth - 1, 15))
  );
  return {
    current: `${year}-${pad(month)}`,
    previous: `${prevYear}-${pad(prevMonth)}`,
    sinceLabel: `the period since 1 ${monthName}`,
  };
}

/** "November 2026" for "2026-11". */
export function monthLabel(key: string): string {
  const [y, m] = key.split("-").map(Number);
  return new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(
    new Date(Date.UTC(y, m - 1, 15))
  );
}

/**
 * The commission a sale is charged at, from its decision: the overflow rate
 * for a sale beyond the limit by a tenant in the live state, and the plan rate
 * for everything else (shadow, suspended, a hard cap, a failure).
 */
export function chargedCommission(
  decision: { failed: boolean; mode: string; basis: OverflowBasis; feePercent: number | null } | null,
  planRate: number
): { platformFeePercent: number; commissionBasis: "plan" | "overflow" } {
  if (decision && !decision.failed && decision.mode === "live" && decision.basis === "overflow" && decision.feePercent !== null) {
    return { platformFeePercent: decision.feePercent, commissionBasis: "overflow" };
  }
  return { platformFeePercent: planRate, commissionBasis: "plan" };
}


/* ------------------------------------------------------------ new signups */

/** Whether overflow is offered to someone choosing a plan now: only once it charges, or is suspended. */
export function overflowOffered(platform: PlatformOverflowMode): boolean {
  return platform === "live" || platform === "suspended";
}

/**
 * A plan card's one line about overflow, or null when the plan has none to
 * offer: it needs a customer limit, a fee, and an overflow rate. The same
 * sentence on the pricing page, at signup and in the change-plan dialog, so
 * a plan reads the same wherever it is chosen.
 */
export function overflowCardLine(plan: {
  billingModel: string;
  overflowFeePercent?: number | null;
  limits: { maxCustomers: number | null };
}): string | null {
  if (plan.billingModel === "free" || plan.limits.maxCustomers === null) return null;
  if (plan.overflowFeePercent === null || plan.overflowFeePercent === undefined) return null;
  return `Past ${plan.limits.maxCustomers} customers, keep selling: ${plan.overflowFeePercent}% of those sales`;
}

/**
 * The terms a new tenant accepts by signing up on a plan that offers
 * overflow: its rate and limit, "keep selling" (overflow decision D2), in force from
 * now, because the plan card said so before they chose it. Null when the
 * plan offers none, which leaves them a hard cap until told otherwise.
 */
export function signupOverflowTerms(
  plan: { billingModel: string; overflowFeePercent?: number | null; limits: { maxCustomers: number | null } },
  now: Date
): TenantOverflowTerms | null {
  if (!overflowCardLine(plan)) return null;
  return {
    mode: "overflow",
    feePercent: plan.overflowFeePercent!,
    maxCustomers: plan.limits.maxCustomers,
    termsVersion: OVERFLOW_TERMS_VERSION,
    startsAt: now,
  };
}

/** "12", or "12 and 15" for a month charged at two rates; today's rate only if the month recorded none. */
export function rateLabel(rates: number[], fallback: number | null): string {
  const unique = [...new Set(rates)].sort((a, b) => a - b);
  if (unique.length === 0) return fallback === null ? "your overflow" : String(fallback);
  if (unique.length === 1) return String(unique[0]);
  return `${unique.slice(0, -1).join(", ")} and ${unique[unique.length - 1]}`;
}

