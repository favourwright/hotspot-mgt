/**
 * Plan changes against a real Firestore: a booked move to a cheaper plan
 * applied when its paid time runs out, once however many callers race to it,
 * and before the billing lock is decided; and an upgrade's top-up moving the
 * tenant when it is applied, or held when the move no longer applies. The
 * timing rules alone are in test-plan-change.mts. Runs against the emulator
 * and refuses to run anywhere else.
 *
 *   npm run test:plan-change-apply
 */
import { generateKeyPairSync } from "node:crypto";
import type { Charge, KnomadPayClient } from "@favourwright/knomad-pay-client";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  console.error("Refusing to run: FIRESTORE_EMULATOR_HOST is not set. Use `npm run test:plan-change-apply`.");
  process.exit(1);
}

process.env.FIREBASE_ADMIN_PROJECT_ID = "demo-plan-change";
process.env.FIREBASE_ADMIN_CLIENT_EMAIL = "test@demo-plan-change.iam.gserviceaccount.com";
process.env.FIREBASE_ADMIN_PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
// No email leaves a test.
delete process.env.MAILTRAP_API_TOKEN;
delete process.env.MAILTRAP_SENDER_EMAIL;

await fetch(
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-plan-change/databases/(default)/documents`,
  { method: "DELETE" }
);

const { adminDb } = await import("../lib/firebase-admin");
const { COLLECTIONS } = await import("../lib/firebase-collections");
const { setKnomadPayClient } = await import("../lib/knomad-pay");
const { confirmBillingCharge } = await import("../lib/billing-charges");
const { getPlanFeeState } = await import("../lib/fee-waivers");
const { applyDueScheduledPlanChange, cancelScheduledPlanChange, applyPlanChangeNow } = await import(
  "../lib/plan-change-apply"
);
const { getBillingPlanById } = await import("../lib/billing-plans");

let failed = 0;
let total = 0;
function check(name: string, ok: boolean, detail = "") {
  total += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`);
}

const OWNER = "owner@example.com";
const DAY = 24 * 60 * 60 * 1000;
const now = new Date();
const days = (n: number) => new Date(now.getTime() + n * DAY);
const asDate = (v: unknown) =>
  v && typeof (v as { toDate?: unknown }).toDate === "function" ? (v as { toDate(): Date }).toDate() : null;

// Knomad Pay, as each reference stands there.
const gateway = new Map<string, Partial<Charge>>();
setKnomadPayClient({
  getCharge: async (reference: string) => {
    const c = gateway.get(reference);
    if (!c) return { ok: false, status: 404, code: "NOT_FOUND", message: "no such charge" };
    const data: Charge = {
      reference,
      status: "succeeded",
      statusReason: null,
      amountKobo: 0,
      currency: "NGN",
      amountPaidKobo: 0,
      checkoutUrl: `https://checkout.example/${reference}`,
      customer: { email: OWNER, name: null },
      description: "billing",
      metadata: { purpose: "billing" },
      split: null,
      paidAt: now.toISOString(),
      paymentMethod: "CARD",
      version: 2,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      ...c,
    };
    return { ok: true, status: 200, data };
  },
} as unknown as KnomadPayClient);

const PLANS = {
  starter: { name: "Starter", monthlyFee: 500_000, platformFeePercent: 0 },
  growth: { name: "Growth", monthlyFee: 1_100_000, platformFeePercent: 0 },
  paye: { name: "Pay as you earn", monthlyFee: 0, platformFeePercent: 10 },
};
for (const [id, p] of Object.entries(PLANS)) {
  await adminDb.collection(COLLECTIONS.BILLING_PLANS).doc(id).set({
    ...p,
    description: "",
    billingModel: p.monthlyFee > 0 ? "flat" : "usage",
    billingInterval: "monthly",
    transactionFeeFlat: 0,
    trialDays: 0,
    limits: { maxRouters: null, maxLocations: null, maxCustomers: null, maxGeneratedVouchers: 0 },
    features: {},
    featureList: [],
    includedAddons: [],
    active: true,
    archivedAt: null,
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
  });
}

async function makeTenant(id: string, planId: keyof typeof PLANS, extra: Record<string, unknown>) {
  const p = PLANS[planId];
  await adminDb.collection(COLLECTIONS.TENANTS).doc(id).set({
    slug: id,
    businessName: `Business ${id}`,
    ownerEmail: OWNER,
    status: "active",
    planId,
    planName: p.name,
    monthlyFee: p.monthlyFee,
    platformFeePercent: p.platformFeePercent,
    nextBillingDate: null,
    scheduledPlanChange: null,
    createdAt: days(-90),
    updatedAt: now,
    ...extra,
  });
}
const tenant = async (id: string) => (await adminDb.collection(COLLECTIONS.TENANTS).doc(id).get()).data()!;
const booked = (planId: keyof typeof PLANS, effectiveAt: Date) => ({
  planId,
  planName: PLANS[planId].name,
  effectiveAt,
  requestedAt: days(-20),
  requestedBy: "u1",
  acceptFrozenLimits: false,
});

// 1. The case the whole design turns on: paid month long over, a move to PAYE
// booked for its end, nobody looked since. Decided on the old plan this tenant
// would owe Starter's fee and be locked over it.
{
  await makeTenant("lapsed", "starter", {
    nextBillingDate: days(-10),
    scheduledPlanChange: booked("paye", days(-10)),
  });
  const state = await getPlanFeeState("lapsed", now);
  const t = await tenant("lapsed");
  check("due move: applied before the fee is decided", state?.status === "no-fee", state?.status);
  check("due move: not locked over the fee they chose to stop", state?.locked === false);
  check("due move: tenant is on the booked plan", t.planId === "paye", t.planId);
  check("due move: the new plan's terms snapshotted", t.monthlyFee === 0 && t.platformFeePercent === 10);
  check("due move: the booking is cleared", t.scheduledPlanChange === null);
  check("due move: reported as nothing booked", state?.scheduledChange === null);
}

// 2. Not due yet: nothing moves, and the booking is reported.
{
  await makeTenant("waiting", "growth", {
    nextBillingDate: days(12),
    scheduledPlanChange: booked("starter", days(12)),
  });
  const state = await getPlanFeeState("waiting", now);
  const t = await tenant("waiting");
  check("booked, not due: still on the paid plan", t.planId === "growth");
  check("booked, not due: still paid", state?.status === "paid", state?.status);
  check("booked, not due: the booking is reported", state?.scheduledChange?.planId === "starter");
}

// 3. Paid to cheaper paid: the debt for the new plan starts where the paid time ended.
{
  await makeTenant("cheaper", "growth", {
    nextBillingDate: days(-1),
    scheduledPlanChange: booked("starter", days(-1)),
  });
  const state = await getPlanFeeState("cheaper", now);
  const t = await tenant("cheaper");
  check("to a cheaper paid plan: moved", t.planId === "starter" && t.monthlyFee === 500_000);
  check("to a cheaper paid plan: owes the new fee", state?.status === "payment-due", state?.status);
  check(
    "to a cheaper paid plan: billing date unchanged",
    asDate(t.nextBillingDate)?.getTime() === days(-1).getTime()
  );
}

// 4. Racing callers apply it once.
{
  await makeTenant("race", "starter", {
    nextBillingDate: days(-1),
    scheduledPlanChange: booked("paye", days(-1)),
  });
  const results = await Promise.all(Array.from({ length: 6 }, () => applyDueScheduledPlanChange("race", now)));
  check("six callers at once: exactly one applies", results.filter(Boolean).length === 1, JSON.stringify(results));
  check("six callers at once: moved", (await tenant("race")).planId === "paye");
}

// 5. A plan deleted since it was chosen: dropped, and the tenant stays put.
{
  await makeTenant("gone", "starter", {
    nextBillingDate: days(-1),
    scheduledPlanChange: { ...booked("paye", days(-1)), planId: "deleted-plan" },
  });
  const applied = await applyDueScheduledPlanChange("gone", now);
  const t = await tenant("gone");
  check("deleted plan: not applied", applied === false);
  check("deleted plan: tenant stays on their plan", t.planId === "starter");
  check("deleted plan: booking dropped", t.scheduledPlanChange === null);
}

// 6. Cancelling, and an immediate move replacing a booking.
{
  await makeTenant("cancel", "growth", { nextBillingDate: days(9), scheduledPlanChange: booked("starter", days(9)) });
  check("cancel: cancelled", (await cancelScheduledPlanChange("cancel")) === true);
  check("cancel: nothing booked after", (await tenant("cancel")).scheduledPlanChange === null);
  check("cancel again: nothing to cancel", (await cancelScheduledPlanChange("cancel")) === false);

  await makeTenant("override", "growth", { nextBillingDate: days(9), scheduledPlanChange: booked("starter", days(9)) });
  await applyPlanChangeNow("override", (await getBillingPlanById("paye"))!, now);
  const t = await tenant("override");
  check("immediate move: replaces the booking", t.planId === "paye" && t.scheduledPlanChange === null);
}

// 7. An upgrade's top-up moves the tenant when it is applied, and only then.
async function seedTopUp(reference: string, tenantId: string, fromPlanId: string, amountKobo: number) {
  await adminDb.collection(COLLECTIONS.BILLING_CHARGES).doc(reference).set({
    reference,
    kind: "plan_change",
    tenantId,
    uid: "u1",
    email: OWNER,
    planId: "growth",
    fromPlanId,
    addonKey: null,
    credits: null,
    priceKobo: amountKobo,
    feeKobo: 0,
    amountKobo,
    couponCode: null,
    status: "pending",
    periodFrom: null,
    periodTo: null,
    createdAt: now,
    appliedAt: null,
  });
  gateway.set(reference, { amountKobo, amountPaidKobo: amountKobo });
}
{
  const paidThrough = days(15);
  await makeTenant("upgrade", "starter", { nextBillingDate: paidThrough, scheduledPlanChange: booked("paye", paidThrough) });
  await seedTopUp("bill_upgrade", "upgrade", "starter", 300_000);
  const result = await confirmBillingCharge("bill_upgrade");
  const t = await tenant("upgrade");
  check("top-up: applied", result.state === "applied", result.state);
  check("top-up: moved to the plan paid for", t.planId === "growth" && t.monthlyFee === 1_100_000);
  check("top-up: billing date unchanged", asDate(t.nextBillingDate)?.getTime() === paidThrough.getTime());
  check("top-up: a booked downgrade is replaced", t.scheduledPlanChange === null);
  const entry = (await adminDb.collection(COLLECTIONS.PLATFORM_REVENUE).doc("bill_upgrade").get()).data();
  check("top-up: on the revenue ledger as plan money", entry?.source === "plan" && entry?.kind === "plan_change", JSON.stringify(entry));
  check("top-up: the price", entry?.amountKobo === 300_000);
  const again = await confirmBillingCharge("bill_upgrade");
  check("top-up reported twice: applied once", again.state === "applied");
}

// 8. Paid for, but the tenant changed plan in between: held, not applied.
{
  await makeTenant("moved", "paye", { nextBillingDate: days(15) });
  await seedTopUp("bill_moved", "moved", "starter", 300_000);
  const result = await confirmBillingCharge("bill_moved");
  const review = (await adminDb.collection(COLLECTIONS.PAYMENT_REVIEWS).doc("bill_moved").get()).data();
  check("stale top-up: held", result.state === "held", result.state);
  check("stale top-up: review says why", review?.kind === "billing_plan_changed", JSON.stringify(review?.kind));
  check("stale top-up: tenant not moved", (await tenant("moved")).planId === "paye");
}

// 9. Overflow terms: the owner's choice is logged, refused before any terms
// exist, and a plan change carries the new plan's rate and limit.
{
  const { setOverflowMode, OverflowNotOfferedError } = await import("../lib/overflow-terms");
  const { TENANT_COLLECTIONS } = await import("../lib/firebase-collections");
  const log = async (id: string) =>
    (await adminDb.collection(TENANT_COLLECTIONS.billingTermsLog(id)).get()).docs.map((d) => d.data());

  await makeTenant("untold", "starter", {});
  let refused = false;
  try {
    await setOverflowMode("untold", "hard_cap", "u1");
  } catch (error) {
    refused = error instanceof OverflowNotOfferedError;
  }
  check("choice before terms: refused", refused);
  check("choice before terms: nothing logged", (await log("untold")).length === 0);

  const startsAt = days(30);
  await makeTenant("told", "starter", {
    overflow: { mode: "overflow", feePercent: 12, maxCustomers: 100, termsVersion: "old", startsAt },
  });
  const chosen = await setOverflowMode("told", "hard_cap", "u1");
  const t = await tenant("told");
  check("choice: saved", t.overflow?.mode === "hard_cap" && chosen.mode === "hard_cap");
  check("choice: rate, limit and start date kept", t.overflow?.feePercent === 12 && t.overflow?.maxCustomers === 100);
  const afterChoice = await log("told");
  check("choice: logged once, by the owner", afterChoice.length === 1 && afterChoice[0].source === "owner" && afterChoice[0].by === "u1");

  await adminDb.collection(COLLECTIONS.BILLING_PLANS).doc("growth").update({
    overflowFeePercent: 15,
    "limits.maxCustomers": 300,
  });
  const { invalidateBillingPlan } = await import("../lib/billing-plans");
  invalidateBillingPlan("growth");
  await applyPlanChangeNow("told", (await getBillingPlanById("growth"))!, now, "u1");
  const moved = await tenant("told");
  check("plan change: the new plan's terms", moved.overflow?.feePercent === 15 && moved.overflow?.maxCustomers === 300, JSON.stringify(moved.overflow));
  check("plan change: the owner's choice kept", moved.overflow?.mode === "hard_cap");
  const afterMove = await log("told");
  check("plan change: logged as an acceptance", afterMove.length === 2 && afterMove.some((e) => e.source === "plan_change"));

  await applyPlanChangeNow("untold", (await getBillingPlanById("growth"))!, now, "u1");
  check("plan change with no terms: none invented", (await tenant("untold")).overflow === undefined && (await log("untold")).length === 0);
}

// 10. Found in review: paying the next period while a cheaper move is booked
// keeps the plan for that period; the booking moves with the paid time.
{
  const paidThrough = days(10);
  await makeTenant("renewer", "growth", { nextBillingDate: paidThrough, scheduledPlanChange: booked("starter", paidThrough) });
  await adminDb.collection(COLLECTIONS.BILLING_CHARGES).doc("bill_renew").set({
    reference: "bill_renew", kind: "plan", tenantId: "renewer", uid: "u1", email: OWNER, planId: "growth",
    fromPlanId: null, quotedPaidThrough: null, addonKey: null, credits: null,
    priceKobo: 1_100_000, feeKobo: 0, amountKobo: 1_100_000, couponCode: null, status: "pending",
    periodFrom: null, periodTo: null, createdAt: now, appliedAt: null,
  });
  gateway.set("bill_renew", { amountKobo: 1_100_000, amountPaidKobo: 1_100_000 });
  const result = await confirmBillingCharge("bill_renew");
  const t = await tenant("renewer");
  const paidTo = asDate(t.nextBillingDate);
  const movesAt = asDate(t.scheduledPlanChange?.effectiveAt);
  check("renewal while booked: applied", result.state === "applied", result.state);
  check("renewal while booked: still on the plan just paid for", t.planId === "growth");
  check("renewal while booked: the move waits for the new paid time",
    paidTo !== null && movesAt !== null && paidTo.getTime() === movesAt.getTime() && paidTo.getTime() > paidThrough.getTime(),
    `${paidTo?.toISOString()} vs ${movesAt?.toISOString()}`);
}

// 11. Found in review: a top-up priced for paid time that has since grown is held.
{
  const quoted = days(15);
  await makeTenant("lengthened", "starter", { nextBillingDate: days(45) });
  await adminDb.collection(COLLECTIONS.BILLING_CHARGES).doc("bill_stale_upgrade").set({
    reference: "bill_stale_upgrade", kind: "plan_change", tenantId: "lengthened", uid: "u1", email: OWNER,
    planId: "growth", fromPlanId: "starter", quotedPaidThrough: quoted, addonKey: null, credits: null,
    priceKobo: 300_000, feeKobo: 0, amountKobo: 300_000, couponCode: null, status: "pending",
    periodFrom: null, periodTo: null, createdAt: now, appliedAt: null,
  });
  gateway.set("bill_stale_upgrade", { amountKobo: 300_000, amountPaidKobo: 300_000 });
  const result = await confirmBillingCharge("bill_stale_upgrade");
  const review = (await adminDb.collection(COLLECTIONS.PAYMENT_REVIEWS).doc("bill_stale_upgrade").get()).data();
  check("top-up after a renewal: held", result.state === "held", result.state);
  check("top-up after a renewal: says why", review?.kind === "billing_plan_changed");
  check("top-up after a renewal: not moved", (await tenant("lengthened")).planId === "starter");
}

// 12. Found in review: the billing date uses the plan's fee now, not the one
// snapshotted at signup. A tenant whose plan was free when they joined and
// paid now is not read as moving from a free plan.
{
  await makeTenant("repriced", "starter", { monthlyFee: 0, nextBillingDate: null });
  await applyPlanChangeNow("repriced", (await getBillingPlanById("growth"))!, now, "u1");
  check("repriced plan: no new debt date from a move between paid plans", (await tenant("repriced")).nextBillingDate === null);
}

setKnomadPayClient(null);
if (failed > 0) {
  console.error(`\n${failed} of ${total} failed.`);
  process.exit(1);
}
console.log(`\nAll ${total} cases passed.`);
process.exit(0);
