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

import { and, count, eq, gt, gte, sql } from "drizzle-orm";
import { db, type Tx } from "@/lib/db";
import { customers, overflowMonths, seatHolds } from "@/lib/db-schema";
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


/** Live seats, and live holds. Both are what the limit is measured against. */
/** Seats held by customers in the active window, plus checkouts still holding one. */
async function seatsTakenIn(q: Tx | ReturnType<typeof db>, tenantId: string, now: Date): Promise<number> {
  const [[seats], [holds]] = await Promise.all([
    q
      .select({ n: count() })
      .from(customers)
      .where(
        and(
          eq(customers.tenantId, tenantId),
          eq(customers.seatHeld, true),
          gte(customers.lastPurchaseAt, activeCustomerWindowStart(now))
        )
      ),
    q
      .select({ n: count() })
      .from(seatHolds)
      .where(and(eq(seatHolds.tenantId, tenantId), gt(seatHolds.expiresAt, now))),
  ]);
  return seats.n + holds.n;
}

/** How many seats are taken: live seats plus live holds. */
export async function countSeatsTaken(tenantId: string, now: Date = new Date()): Promise<number> {
  return seatsTakenIn(db(), tenantId, now);
}

/** When a buyer's checkout hold runs out, or null when they have none. */
export async function readSeatHold(tenantId: string, uid: string): Promise<Date | null> {
  const [row] = await db()
    .select({ expiresAt: seatHolds.expiresAt })
    .from(seatHolds)
    .where(and(eq(seatHolds.tenantId, tenantId), eq(seatHolds.uid, uid)));
  return row?.expiresAt ?? null;
}

/** Holds a seat for a buyer's checkout, replacing any hold they had. */
export async function writeSeatHold(
  q: Tx | ReturnType<typeof db>,
  hold: { tenantId: string; uid: string; expiresAt: Date; createdAt: Date }
): Promise<void> {
  await q
    .insert(seatHolds)
    .values(hold)
    .onConflictDoUpdate({
      target: [seatHolds.tenantId, seatHolds.uid],
      set: { expiresAt: hold.expiresAt, createdAt: hold.createdAt },
    });
}

/** Lets a buyer's hold go: paid (the customer row holds the seat now) or abandoned. */
export async function releaseSeatHold(
  tenantId: string,
  uid: string,
  q: Tx | ReturnType<typeof db> = db()
): Promise<void> {
  await q.delete(seatHolds).where(and(eq(seatHolds.tenantId, tenantId), eq(seatHolds.uid, uid)));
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
    const heldUntil = await readSeatHold(input.tenantId, input.uid);
    if (heldUntil && heldUntil.getTime() > now.getTime()) {
      return result(classifySale({ ...rules, buyerHasSeat: true, seatsTaken: 0 }), null);
    }

    const hold = { tenantId: input.tenantId, uid: input.uid, expiresAt: new Date(now.getTime() + SEAT_HOLD_MS), createdAt: now };
    const counted = await countSeatsTaken(input.tenantId, now);

    if (!needsSeatLock(counted, limit)) {
      const c = classifySale({ ...rules, buyerHasSeat: false, seatsTaken: counted });
      if (c.seat === "take") await writeSeatHold(db(), hold);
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
        const taken = await seatsTakenIn(tx, input.tenantId, now);
        inLock = { c: classifySale({ ...rules, buyerHasSeat: false, seatsTaken: taken }), taken };
      },
      write: async (tx) => {
        if ((inLock as { c: SaleClassification } | null)?.c.seat === "take") await writeSeatHold(tx, hold);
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
export type OverflowMonth = typeof overflowMonths.$inferSelect;

/** A tenant's tallies for one month, or undefined when nothing was counted. */
export async function readOverflowMonth(
  tenantId: string,
  month: string,
  q: Tx | ReturnType<typeof db> = db()
): Promise<OverflowMonth | undefined> {
  const [row] = await q
    .select()
    .from(overflowMonths)
    .where(and(eq(overflowMonths.tenantId, tenantId), eq(overflowMonths.month, month)));
  return row;
}

type Counter = "overflowSales" | "overflowCommissionKobo" | "shadowSales" | "shadowCommissionKobo" | "freshSales" | "refusals";

/**
 * Adds to a month's counters, creating the month at zero first: the
 * Postgres form of a merge write of FieldValue.increment. `addRate` joins
 * the month's rates charged unless it is already there (arrayUnion).
 */
async function addToMonth(
  q: Tx | ReturnType<typeof db>,
  tenantId: string,
  month: string,
  add: Partial<Record<Counter, number>>,
  addRate: number | null,
  now: Date
): Promise<void> {
  const set: Record<string, unknown> = { updatedAt: now };
  for (const [field, n] of Object.entries(add) as Array<[Counter, number]>) {
    set[field] = sql`${overflowMonths[field]} + ${n}`;
  }
  if (addRate !== null) {
    set.ratesCharged = sql`case when ${addRate}::double precision = any(${overflowMonths.ratesCharged}) then ${overflowMonths.ratesCharged} else array_append(${overflowMonths.ratesCharged}, ${addRate}::double precision) end`;
  }
  await q
    .insert(overflowMonths)
    .values({ tenantId, month, ...add, ratesCharged: addRate === null ? [] : [addRate], updatedAt: now })
    .onConflictDoUpdate({ target: [overflowMonths.tenantId, overflowMonths.month], set });
}

/** Adds one sale to its month's tally, inside fulfilment's bookkeeping transaction. */
export async function tallyOverflowSale(
  tx: Tx,
  tenantId: string,
  decision: OverflowDecision,
  charged: boolean,
  month: string
): Promise<void> {
  const now = new Date();
  const add: Partial<Record<Counter, number>> = {};
  let rate: number | null = null;
  if (decision.basis === "overflow") {
    const kobo = decision.wouldBeCommissionKobo ?? 0;
    if (charged) {
      add.overflowSales = 1;
      add.overflowCommissionKobo = kobo;
      // The rates actually charged this month, for the statement: the
      // tenant's terms today may not be the ones in force then.
      rate = decision.feePercent;
    } else {
      add.shadowSales = 1;
      add.shadowCommissionKobo = kobo;
    }
  }
  if (decision.intent === "fresh") add.freshSales = 1;
  if (Object.keys(add).length === 0) return;
  await addToMonth(tx, tenantId, month, add, rate, now);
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
    await addToMonth(db(), tenantId, shadowMonth(now), { refusals: 1 }, null, now);
  } catch (error) {
    console.error(`[overflow] refusal not counted for ${tenantId}:`, error);
  }
}
