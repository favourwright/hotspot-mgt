/**
 * Customer-limit seats against a real Firestore (lib/customer-seats.ts): the
 * last seat goes to exactly one of many buyers at once, a held seat counts
 * until it expires, no customer document is written before payment (that
 * would exempt the buyer from the limit), and a decision that cannot be made
 * is recorded as the plan rate rather than refusing or overcharging. The
 * rules alone are in test-overflow-classify.mts. Runs against the emulator
 * and refuses to run anywhere else.
 *
 *   npm run test:seat-race
 */
import { generateKeyPairSync } from "node:crypto";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  console.error("Refusing to run: FIRESTORE_EMULATOR_HOST is not set. Use `npm run test:seat-race`.");
  process.exit(1);
}

process.env.FIREBASE_ADMIN_PROJECT_ID = "demo-seats";
process.env.FIREBASE_ADMIN_CLIENT_EMAIL = "test@demo-seats.iam.gserviceaccount.com";
process.env.FIREBASE_ADMIN_PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

await fetch(
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-seats/databases/(default)/documents`,
  { method: "DELETE" }
);

const { adminDb } = await import("../lib/firebase-admin");
const { TENANT_COLLECTIONS } = await import("../lib/firebase-collections");
const { DEFAULT_PLATFORM_CONFIG, setPlatformConfig } = await import("../lib/platform-config");
const { decideOverflow, resolveOverflowContext, countSeatsTaken, countShadowRefusal, shadowMonth } = await import(
  "../lib/customer-seats"
);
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

async function seatCustomers(tenantId: string, count: number) {
  const batch = adminDb.batch();
  for (let i = 0; i < count; i++) {
    batch.set(adminDb.collection(TENANT_COLLECTIONS.customers(tenantId)).doc(`seated-${i}`), {
      uid: `seated-${i}`,
      email: `s${i}@example.com`,
      totalVouchers: 1,
      totalSpent: PRICE,
      joinedAt: daysAgo(20),
      lastPurchaseAt: daysAgo(2),
      seatHeld: true,
    });
  }
  await batch.commit();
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
  (await adminDb.collection(TENANT_COLLECTIONS.customers(tenantId)).count().get()).data().count;

// 1. Off: nothing is read or written.
await setPlatformConfig({ ...DEFAULT_PLATFORM_CONFIG, overflowBilling: "off" });
check("off: no decision", (await decide("t-off", "u1")) === null);
check("off: no hold written", (await countSeatsTaken("t-off", now)) === 0);

await setPlatformConfig({ ...DEFAULT_PLATFORM_CONFIG, overflowBilling: "shadow" });

// 2. Far from the limit: a seat is held straight away, and no customer document exists yet.
{
  const results = await Promise.all(["a", "b", "c"].map((u) => decide("t-roomy", u, billingPlan(100))));
  check("roomy: every buyer takes a seat", results.every((r) => r?.seat === "take" && r.basis === "plan"), JSON.stringify(results.map((r) => r?.seat)));
  check("roomy: three holds counted", (await countSeatsTaken("t-roomy", now)) === 3);
  check("roomy: no customer document before payment", (await customerCount("t-roomy")) === 0);
}

// 3. The last seat, ten buyers at once: exactly one gets it.
{
  await seatCustomers("t-race", 24);
  const buyers = Array.from({ length: 10 }, (_, i) => `racer-${i}`);
  const results = await Promise.all(buyers.map((u) => decide("t-race", u)));
  const took = results.filter((r) => r?.seat === "take");
  const over = results.filter((r) => r?.basis === "overflow");
  const failedOnes = results.filter((r) => r?.failed);
  // The invariants, which must hold however the race goes. A claim that loses
  // the lock too often fails safe at the plan rate (lib/customer-seats.ts), so
  // "nobody failed" is not one of them: it depends on how busy the machine is.
  check("race: never more than one buyer takes the last seat", took.length <= 1, `took ${took.length}`);
  check("race: the free seat is not lost to overflow (taken, or a claim failed safe)",
    took.length === 1 || failedOnes.length > 0, `took ${took.length}, failed ${failedOnes.length}`);
  check("race: everyone else is beyond the limit or failed safe",
    took.length + over.length + failedOnes.length === 10, `took ${took.length}, over ${over.length}, failed ${failedOnes.length}`);
  if (failedOnes.length > 0) console.log(`      note: ${failedOnes.length} claims failed safe under contention`);
  check("race: overflow at the plan's rate", over.every((r) => r?.feePercent === 12));
  check("race: what it would have paid", over.every((r) => r?.wouldBeCommissionKobo === 6000));
  check("race: overflow writes seatHeld false", over.every((r) => r?.seatAfter === false));
  check("race: seats taken never above the limit", (await countSeatsTaken("t-race", now)) <= 25);

  // 4. The winner opening a second checkout keeps their hold.
  // Every claim failing safe leaves no winner; take the seat with a calm buyer
  // so the checks below test holds, not the race again.
  const winnerIndex = results.findIndex((r) => r?.seat === "take");
  const winner = winnerIndex >= 0 ? buyers[winnerIndex] : "calm-winner";
  if (winnerIndex < 0) await decide("t-race", winner);
  const again = await decide("t-race", winner);
  check("second checkout: keeps the hold", again?.seat === "keep" && again.basis === "plan");
  check("second checkout: no extra hold", (await countSeatsTaken("t-race", now)) === 25);

  // 5. A hold that expired is not counted, and the next buyer takes the seat.
  await adminDb.collection(TENANT_COLLECTIONS.seatHolds("t-race")).doc(winner).update({ expiresAt: daysAgo(1) });
  const late = await decide("t-race", "latecomer");
  check("expired hold: the seat is free again", late?.seat === "take", late?.seat);

  // 6. A lapsed seat holder at a full tenant is beyond the limit.
  const lapsed = await decide("t-race", "lapsed", billingPlan(25), {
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
  const regular = await decide("t-race", "seated-0", billingPlan(25), {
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
check("unlimited plan: no decision", (await decide("t-unlimited", "u1", billingPlan(null))) === null);
{
  await seatCustomers("t-free", 5);
  const r = await decide("t-free", "u-new", billingPlan(5, { billingModel: "free", monthlyFee: 0, overflowFeePercent: null }));
  check("free plan, full: never overflow", r?.basis === "plan" && r.seat === "none");
}

// 8. A decision that cannot be made is recorded at the plan rate, seat left alone.
{
  // An empty path segment: every read under it throws.
  const r = await decide("bad//tenant", "u1");
  check("failure: never throws, sold at the plan rate", r?.failed === true && r.basis === "plan");
  check("failure: seat left as it was", r?.seatAfter === null);
}

// 10. Payment turns the hold into a seat, in the same write as the stamp it
// is measured with; a sale beyond the limit clears a stale seat.
{
  const { applyCustomerBookkeeping } = await import("../lib/voucher-fulfilment");
  const decisionFor = (seat: boolean | null) =>
    seat === null
      ? null
      : ({
          mode: "shadow", basis: seat ? "plan" : "overflow", seat: seat ? "take" : "none", seatAfter: seat,
          limit: 100, seatsTaken: 0, feePercent: 12, wouldBeCommissionKobo: seat ? null : 6000, intent: "reuse", failed: false,
        } as const);
  const pay = (uid: string, seat: boolean | null) =>
    adminDb.runTransaction((tx) =>
      applyCustomerBookkeeping(tx, {
        tenantId: "t-pay",
        buyer: { uid, email: `${uid}@example.com` },
        amountKobo: PRICE,
        seat,
        decision: decisionFor(seat),
        charged: false,
      })
    );
  const held = await decide("t-pay", "newcomer", billingPlan(100));
  check("pay: seat held at checkout", held?.seat === "take");
  const before = await countSeatsTaken("t-pay", now);
  await pay("newcomer", held!.seatAfter);
  const doc = (await adminDb.collection(TENANT_COLLECTIONS.customers("t-pay")).doc("newcomer").get()).data();
  const hold = await adminDb.collection(TENANT_COLLECTIONS.seatHolds("t-pay")).doc("newcomer").get();
  check("pay: the customer now holds the seat", doc?.seatHeld === true && doc?.lastPurchaseAt !== undefined);
  check("pay: the hold is gone", !hold.exists);
  check("pay: still one seat taken, not two", (await countSeatsTaken("t-pay", now)) === before, `${before} then ${await countSeatsTaken("t-pay", now)}`);

  await adminDb.collection(TENANT_COLLECTIONS.customers("t-pay")).doc("stale").set({
    uid: "stale", email: "stale@example.com", totalVouchers: 1, totalSpent: PRICE,
    joinedAt: daysAgo(90), lastPurchaseAt: daysAgo(45), seatHeld: true,
  });
  await pay("stale", false);
  const stale = (await adminDb.collection(TENANT_COLLECTIONS.customers("t-pay")).doc("stale").get()).data();
  check("pay beyond the limit: a stale seat is cleared, not revived", stale?.seatHeld === false);

  await pay("untouched", null);
  const untouched = (await adminDb.collection(TENANT_COLLECTIONS.customers("t-pay")).doc("untouched").get()).data();
  check("pay with no decision: seat field not written", untouched !== undefined && !("seatHeld" in untouched));
}

// 9. Turned-away buyers are tallied per Lagos month.
{
  await countShadowRefusal("t-full", now);
  await countShadowRefusal("t-full", now);
  const tally = (await adminDb.collection(TENANT_COLLECTIONS.overflowMonths("t-full")).doc(shadowMonth(now)).get()).data();
  check("refusals tallied for the month", tally?.refusals === 2, JSON.stringify(tally));
}

if (failed > 0) {
  console.error(`\n${failed} of ${total} failed.`);
  process.exit(1);
}
console.log(`\nAll ${total} cases passed.`);
process.exit(0);
