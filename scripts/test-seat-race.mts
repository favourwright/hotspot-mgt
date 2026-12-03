/**
 * Customer-limit seats on Postgres (lib/customer-seats.ts): the last seat
 * goes to exactly one of many buyers at once, a held seat counts until it
 * expires, no customer row is written before payment (that would exempt the
 * buyer from the limit), and a decision that cannot be made is recorded as
 * the plan rate rather than refusing or overcharging. The rules alone are in
 * test-overflow-classify.mts.
 *
 * The race needs real concurrent connections, so this runs against staging
 * (PGlite has one connection). Everything it makes is under throwaway
 * `zz-seat-` ids and is deleted at the end, pass or fail. It sets staging's
 * platform config to shadow mode for the run and puts it back after.
 *
 *   npm run test:seat-race -- --target staging
 */
import { loadScriptEnv } from "./load-env.mjs";
import { pointAtTarget, targetFromArgs } from "./db-target.mjs";

const target = targetFromArgs();
if (target !== "staging") {
  console.error("This test writes rows; run it against staging only.");
  process.exit(1);
}
loadScriptEnv();
pointAtTarget(target);

const { and, count, eq, like } = await import("drizzle-orm");
const { db } = await import("../lib/db");
const { billingPlans, customers, overflowMonths, seatHolds, tenants } = await import("../lib/db-schema");
const { getPlatformConfig, setPlatformConfig } = await import("../lib/platform-config");
const { decideOverflow, resolveOverflowContext, countSeatsTaken, countShadowRefusal, readOverflowMonth, shadowMonth } =
  await import("../lib/customer-seats");
const { applyCustomerBookkeeping } = await import("../lib/voucher-fulfilment");
const { BillingPlanSchema } = await import("../types/schemas");

let failed = 0;
let total = 0;
function check(name: string, ok: boolean, detail = "") {
  total += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`);
}

const DAY = 24 * 60 * 60 * 1000;
const now = new Date();
const daysAgo = (n: number) => new Date(now.getTime() - n * DAY);
const PRICE = 50_000;
const run = `zz-seat-${Date.now()}`;
const T = (name: string) => `${run}-${name}`;
const planId = `${run}-plan`;

const billingPlan = (limit: number | null, extra: Record<string, unknown> = {}) =>
  BillingPlanSchema.parse({
    id: "capped",
    name: "Growth",
    billingModel: "flat",
    monthlyFee: 500_000,
    overflowFeePercent: 12,
    limits: { maxCustomers: limit, maxRouters: null, maxLocations: null, maxGeneratedVouchers: 0 },
    createdAt: now,
    updatedAt: now,
    ...extra,
  });

const customerRow = (tenantId: string, uid: string, lastPurchaseDaysAgo: number, seatHeld: boolean) => ({
  tenantId,
  uid,
  email: `${uid}@example.invalid`,
  totalVouchers: 1,
  totalSpent: PRICE,
  joinedAt: daysAgo(90),
  lastPurchaseAt: daysAgo(lastPurchaseDaysAgo),
  seatHeld,
});
async function seatCustomers(tenantId: string, n: number) {
  await db()
    .insert(customers)
    .values(Array.from({ length: n }, (_, i) => ({ ...customerRow(tenantId, `seated-${i}`, 2, true), joinedAt: daysAgo(20) })));
}
const decide = async (
  tenantId: string,
  uid: string,
  plan = billingPlan(25),
  customer: Parameters<typeof decideOverflow>[0]["customer"] = null,
  tenant: { overflow?: unknown; scheduledPlanChange?: unknown } = {}
) => {
  const context = await resolveOverflowContext({ tenant, billingPlan: plan, now });
  return context ? decideOverflow({ tenantId, context, customer, uid, priceKobo: PRICE, intent: "reuse", now }) : null;
};
const customerCount = async (tenantId: string) =>
  (await db().select({ n: count() }).from(customers).where(eq(customers.tenantId, tenantId)))[0].n;
const readCustomer = async (tenantId: string, uid: string) =>
  (await db().select().from(customers).where(and(eq(customers.tenantId, tenantId), eq(customers.uid, uid))))[0];

const tenantIds = ["off", "roomy", "race", "unlimited", "free", "pay", "full"].map(T);
const savedConfig = await getPlatformConfig();

try {
  await db().insert(billingPlans).values({
    id: planId,
    name: "zz seat",
    billingModel: "flat",
    limits: { maxLocations: null, maxRouters: null, maxCustomers: 25, maxGeneratedVouchers: 0 },
    active: false,
  } as typeof billingPlans.$inferInsert);
  await db()
    .insert(tenants)
    .values(
      tenantIds.map((id) => ({
        id,
        slug: id,
        businessName: "Seat test",
        ownerUid: `${id}-owner`,
        ownerEmail: "seat@example.invalid",
        status: "active",
        planId,
        platformFeePercent: 0,
        monthlyFee: 0,
      }))
    );

  // 1. Off: nothing is read or written.
  await setPlatformConfig({ ...savedConfig, overflowBilling: "off" });
  check("off: no decision", (await decide(T("off"), "u1")) === null);
  check("off: no hold written", (await countSeatsTaken(T("off"), now)) === 0);

  await setPlatformConfig({ ...savedConfig, overflowBilling: "shadow" });

  // 2. Far from the limit: a seat is held straight away, and no customer row exists yet.
  {
    const results = await Promise.all(["a", "b", "c"].map((u) => decide(T("roomy"), u, billingPlan(100))));
    check("roomy: every buyer takes a seat", results.every((r) => r?.seat === "take" && r.basis === "plan"), JSON.stringify(results.map((r) => r?.seat)));
    check("roomy: three holds counted", (await countSeatsTaken(T("roomy"), now)) === 3);
    check("roomy: no customer row before payment", (await customerCount(T("roomy"))) === 0);
  }

  // 3. The last seat, ten buyers at once: exactly one gets it.
  {
    await seatCustomers(T("race"), 24);
    const buyers = Array.from({ length: 10 }, (_, i) => `racer-${i}`);
    const results = await Promise.all(buyers.map((u) => decide(T("race"), u)));
    const took = results.filter((r) => r?.seat === "take");
    const over = results.filter((r) => r?.basis === "overflow");
    const failedOnes = results.filter((r) => r?.failed);
    // The lock waits rather than aborting, so nobody should fail safe here.
    check("race: exactly one buyer takes the last seat", took.length === 1, `took ${took.length}`);
    check("race: everyone else is beyond the limit", over.length === 9, `over ${over.length}, failed ${failedOnes.length}`);
    check("race: overflow at the plan's rate", over.every((r) => r?.feePercent === 12));
    check("race: what it would have paid", over.every((r) => r?.wouldBeCommissionKobo === 6000));
    check("race: overflow writes seatHeld false", over.every((r) => r?.seatAfter === false));
    check("race: seats taken exactly the limit", (await countSeatsTaken(T("race"), now)) === 25);

    // 4. The winner opening a second checkout keeps their hold.
    const winner = buyers[results.findIndex((r) => r?.seat === "take")] ?? "calm-winner";
    if (took.length === 0) await decide(T("race"), winner);
    const again = await decide(T("race"), winner);
    check("second checkout: keeps the hold", again?.seat === "keep" && again.basis === "plan");
    check("second checkout: no extra hold", (await countSeatsTaken(T("race"), now)) === 25);

    // 5. A hold that expired is not counted, and the next buyer takes the seat.
    await db()
      .update(seatHolds)
      .set({ expiresAt: daysAgo(1) })
      .where(and(eq(seatHolds.tenantId, T("race")), eq(seatHolds.uid, winner)));
    const late = await decide(T("race"), "latecomer");
    check("expired hold: the seat is free again", late?.seat === "take", late?.seat);

    // 6. A lapsed seat holder at a full tenant is beyond the limit.
    const lapsed = await decide(T("race"), "lapsed", billingPlan(25), {
      uid: "lapsed",
      email: "l@example.com",
      totalVouchers: 3,
      totalSpent: 3 * PRICE,
      joinedAt: daysAgo(90),
      lastPurchaseAt: daysAgo(40),
      seatHeld: true,
    });
    check("lapsed seat holder: beyond the limit", lapsed?.basis === "overflow");
    check("lapsed seat holder: seat written false", lapsed?.seatAfter === false);

    // A live seat holder costs no claim at all.
    const regular = await decide(T("race"), "seated-0", billingPlan(25), {
      uid: "seated-0",
      email: "s0@example.com",
      totalVouchers: 1,
      totalSpent: PRICE,
      joinedAt: daysAgo(20),
      lastPurchaseAt: daysAgo(2),
      seatHeld: true,
    });
    check("live seat holder: within the limit, kept", regular?.basis === "plan" && regular.seat === "keep");
  }

  // 7. No customer limit, and a free plan.
  check("unlimited plan: no decision", (await decide(T("unlimited"), "u1", billingPlan(null))) === null);
  {
    await seatCustomers(T("free"), 5);
    const r = await decide(T("free"), "u-new", billingPlan(5, { billingModel: "free", monthlyFee: 0, overflowFeePercent: null }));
    check("free plan, full: never overflow", r?.basis === "plan" && r.seat === "none");
  }

  // 8. A decision that cannot be made is recorded at the plan rate, seat left
  // alone. A tenant with no row: the hold's foreign key refuses the write.
  {
    const r = await decide(`${run}-missing`, "u1", billingPlan(100));
    check("failure: never throws, sold at the plan rate", r?.failed === true && r.basis === "plan");
    check("failure: seat left as it was", r?.seatAfter === null);
  }

  // 9. Turned-away buyers are tallied per Lagos month.
  {
    await countShadowRefusal(T("full"), now);
    await countShadowRefusal(T("full"), now);
    const tally = await readOverflowMonth(T("full"), shadowMonth(now));
    check("refusals tallied for the month", tally?.refusals === 2, JSON.stringify(tally));
  }

  // 10. Payment turns the hold into a seat, in the same transaction as the
  // stamp it is measured with; a sale beyond the limit clears a stale seat.
  {
    const decisionFor = (seat: boolean | null) =>
      seat === null
        ? null
        : ({
            mode: "shadow", basis: seat ? "plan" : "overflow", seat: seat ? "take" : "none", seatAfter: seat,
            limit: 100, seatsTaken: 0, feePercent: 12, wouldBeCommissionKobo: seat ? null : 6000, intent: "reuse", failed: false,
          } as const);
    const pay = (uid: string, seat: boolean | null) =>
      db().transaction((tx) =>
        applyCustomerBookkeeping(tx, {
          tenantId: T("pay"),
          buyer: { uid, email: `${uid}@example.invalid` },
          amountKobo: PRICE,
          seat,
          decision: decisionFor(seat),
          charged: false,
        })
      );
    const held = await decide(T("pay"), "newcomer", billingPlan(100));
    check("pay: seat held at checkout", held?.seat === "take");
    const before = await countSeatsTaken(T("pay"), now);
    await pay("newcomer", held!.seatAfter);
    const row = await readCustomer(T("pay"), "newcomer");
    const [hold] = await db()
      .select()
      .from(seatHolds)
      .where(and(eq(seatHolds.tenantId, T("pay")), eq(seatHolds.uid, "newcomer")));
    check("pay: the customer now holds the seat", row?.seatHeld === true && row.lastPurchaseAt !== null);
    check("pay: the hold is gone", hold === undefined);
    const after = await countSeatsTaken(T("pay"), now);
    check("pay: still one seat taken, not two", after === before, `${before} then ${after}`);

    await db().insert(customers).values(customerRow(T("pay"), "stale", 45, true));
    await pay("stale", false);
    check("pay beyond the limit: a stale seat is cleared, not revived", (await readCustomer(T("pay"), "stale"))?.seatHeld === false);

    await pay("untouched", null);
    const untouched = await readCustomer(T("pay"), "untouched");
    check("pay with no decision: customer written, seat at its default", untouched !== undefined && untouched.seatHeld === false);
  }
} finally {
  await setPlatformConfig(savedConfig);
  for (const table of [seatHolds, customers, overflowMonths]) {
    await db().delete(table).where(like(table.tenantId, `${run}%`));
  }
  await db().delete(tenants).where(like(tenants.id, `${run}%`));
  await db().delete(billingPlans).where(eq(billingPlans.id, planId));
}

if (failed > 0) {
  console.error(`\n${failed} of ${total} failed.`);
  process.exit(1);
}
console.log(`\nAll ${total} cases passed.`);
process.exit(0);
