/**
 * Overflow billing live, against a real Firestore: a tenant past their start
 * date sells to new customers beyond the limit instead of turning them away,
 * at their own snapshotted rate; one who chose the hard cap, or whose date
 * has not come, still turns them away; suspension sells at the plan rate; a
 * booked PAYE move caps the rate; each sale is tallied once in its month; the
 * notice gives terms once; the statement goes once; and the usage line and
 * limit emails count seats. The rules alone are in test-overflow-classify.mts.
 * Runs against the emulator and refuses to run anywhere else.
 *
 *   npm run test:overflow-live
 */
import { generateKeyPairSync } from "node:crypto";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  console.error("Refusing to run: FIRESTORE_EMULATOR_HOST is not set. Use `npm run test:overflow-live`.");
  process.exit(1);
}

process.env.FIREBASE_ADMIN_PROJECT_ID = "demo-overflow-live";
process.env.FIREBASE_ADMIN_CLIENT_EMAIL = "test@demo-overflow-live.iam.gserviceaccount.com";
process.env.FIREBASE_ADMIN_PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
delete process.env.MAILTRAP_API_TOKEN;
delete process.env.MAILTRAP_SENDER_EMAIL;

await fetch(
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-overflow-live/databases/(default)/documents`,
  { method: "DELETE" }
);

const { adminDb } = await import("../lib/firebase-admin");
const { COLLECTIONS, TENANT_COLLECTIONS } = await import("../lib/firebase-collections");
const { DEFAULT_PLATFORM_CONFIG, setPlatformConfig } = await import("../lib/platform-config");
const { checkPurchaseEligibility } = await import("../lib/purchase-eligibility");
const { decideOverflow, chargedCommission, overflowMonthRef, shadowMonth } = await import("../lib/customer-seats");
const { applyCustomerBookkeeping } = await import("../lib/voucher-fulfilment");
const { startOverflowWithNotice } = await import("../lib/overflow-notice");
const { sendDueOverflowStatements } = await import("../lib/overflow-statement");
const { getCustomerUsage } = await import("../lib/plan-usage");
const { checkCustomerLimitNotice } = await import("../lib/customer-limit-notice");
const { lagosMonths } = await import("../lib/overflow");

let failed = 0;
let total = 0;
function check(name: string, ok: boolean, detail = "") {
  total += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`);
}

const DAY = 24 * 60 * 60 * 1000;
const now = new Date();
const days = (n: number) => new Date(now.getTime() + n * DAY);
const PRICE = 50_000;
const LIMIT = 3;

async function plan(id: string, fields: Record<string, unknown>) {
  await adminDb.collection(COLLECTIONS.BILLING_PLANS).doc(id).set({
    name: id,
    description: "",
    billingModel: "flat",
    monthlyFee: 500_000,
    platformFeePercent: 0,
    overflowFeePercent: 15,
    billingInterval: "monthly",
    transactionFeeFlat: 0,
    trialDays: 0,
    limits: { maxCustomers: LIMIT, maxRouters: null, maxLocations: null, maxGeneratedVouchers: 0 },
    features: {},
    featureList: [],
    includedAddons: [],
    active: true,
    archivedAt: null,
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
    ...fields,
  });
}
await plan("starter", {});
await plan("growth", { monthlyFee: 1_100_000, limits: { maxCustomers: 300, maxRouters: null, maxLocations: null, maxGeneratedVouchers: 0 } });
await plan("paye", { monthlyFee: 0, platformFeePercent: 10, billingModel: "usage", overflowFeePercent: null, limits: { maxCustomers: null, maxRouters: null, maxLocations: null, maxGeneratedVouchers: 0 } });

/** A tenant on Starter, paid ahead, full: LIMIT seated active customers. */
async function fullTenant(id: string, extra: Record<string, unknown> = {}) {
  await adminDb.collection(COLLECTIONS.TENANTS).doc(id).set({
    slug: id,
    businessName: `Business ${id}`,
    ownerEmail: "owner@example.com",
    status: "active",
    planId: "starter",
    planName: "starter",
    monthlyFee: 500_000,
    platformFeePercent: 0,
    nextBillingDate: days(20),
    createdAt: days(-90),
    updatedAt: now,
    ...extra,
  });
  const batch = adminDb.batch();
  for (let i = 0; i < LIMIT; i++) {
    batch.set(adminDb.collection(TENANT_COLLECTIONS.customers(id)).doc(`c${i}`), {
      uid: `c${i}`, email: `c${i}@example.com`, totalVouchers: 1, totalSpent: PRICE,
      joinedAt: days(-20), lastPurchaseAt: days(-2), seatHeld: true,
    });
  }
  await batch.commit();
}
const terms = (over: Record<string, unknown> = {}) => ({
  mode: "overflow", feePercent: 12, maxCustomers: LIMIT, termsVersion: "v", startsAt: days(-1), ...over,
});
const tenantDoc = async (id: string) => (await adminDb.collection(COLLECTIONS.TENANTS).doc(id).get()).data()!;
const eligible = async (id: string, uid = "newcomer") => {
  const t = await tenantDoc(id);
  return checkPurchaseEligibility({
    tenant: { id, planId: t.planId, platformFeePercent: t.platformFeePercent, overflow: t.overflow, scheduledPlanChange: t.scheduledPlanChange },
    uid,
  });
};

await setPlatformConfig({ ...DEFAULT_PLATFORM_CONFIG, overflowBilling: "live" });

// 1. Live, past the start date: a new customer at a full tenant is sold to, at their own rate.
{
  await fullTenant("live", { overflow: terms() });
  const e = await eligible("live");
  check("live: a new customer at a full tenant is not turned away", e.ok === true, JSON.stringify(e));
  if (e.ok) {
    check("live: state is live", e.overflow?.state === "live");
    check("live: the rate is their own snapshot, not the plan's 15%", e.overflow?.rate === 12, String(e.overflow?.rate));
    const d = await decideOverflow({ tenantId: "live", context: e.overflow!, customer: e.customer, uid: "newcomer", priceKobo: PRICE, intent: "fresh" });
    check("live: beyond the limit", d.basis === "overflow" && !d.failed);
    const c = chargedCommission(d, 0);
    check("live: split at the overflow rate", c.platformFeePercent === 12 && c.commissionBasis === "overflow", JSON.stringify(c));

    // 8. Bookkeeping tallies it once, as charged, and the fresh code.
    await adminDb.runTransaction((tx) =>
      applyCustomerBookkeeping(tx, {
        tenantId: "live", buyer: { uid: "newcomer", email: "n@example.com" }, amountKobo: PRICE,
        seat: d.seatAfter, decision: d, charged: true,
      })
    );
    const tally = (await overflowMonthRef("live", shadowMonth(now)).get()).data();
    check("tally: one charged overflow sale", tally?.overflowSales === 1 && tally?.overflowCommissionKobo === 6000, JSON.stringify(tally));
    check("tally: counted as bought for somebody else", tally?.freshSales === 1);
    check("tally: nothing counted as recorded-only", tally?.shadowSales === undefined);
  }
}

// 2. A tenant who chose the hard cap still turns new customers away.
{
  await fullTenant("capped", { overflow: terms({ mode: "hard_cap" }) });
  const e = await eligible("capped");
  check("hard cap: turned away", e.ok === false && e.status === 403, JSON.stringify(e));
}

// 3. Before the start date they were told: still turned away, nothing charged.
{
  await fullTenant("waiting", { overflow: terms({ startsAt: days(10) }) });
  const e = await eligible("waiting");
  check("before the start date: turned away as before", e.ok === false && e.status === 403);
}

// 4. A plan with no overflow fee is a hard cap: nothing starts, turned away.
{
  await plan("hardcap", { overflowFeePercent: null });
  await fullTenant("untold", { planId: "hardcap", planName: "hardcap" });
  const e = await eligible("untold");
  check("plan with no overflow fee: turned away", e.ok === false);
  check("plan with no overflow fee: nothing started", (await tenantDoc("untold")).overflow === undefined);
}

// 5. A booked PAYE move caps the rate at PAYE's.
{
  await fullTenant("leaving", {
    overflow: terms({ feePercent: 12 }),
    scheduledPlanChange: { planId: "paye", planName: "paye", effectiveAt: days(20), requestedAt: now, requestedBy: "u1", acceptFrozenLimits: false },
  });
  const e = await eligible("leaving");
  check("booked PAYE move: the lower rate", e.ok === true && e.overflow?.rate === 10, e.ok ? String(e.overflow?.rate) : "refused");
}

// 6. Suspended: still sold to, at the plan rate.
{
  await setPlatformConfig({ ...DEFAULT_PLATFORM_CONFIG, overflowBilling: "suspended" });
  const e = await eligible("live", "another");
  check("suspended: still not turned away", e.ok === true);
  if (e.ok) {
    const d = await decideOverflow({ tenantId: "live", context: e.overflow!, customer: null, uid: "another", priceKobo: PRICE, intent: "reuse" });
    check("suspended: recorded beyond the limit", d.basis === "overflow" && d.mode === "suspended");
    check("suspended: split at the plan rate", chargedCommission(d, 0).commissionBasis === "plan");
  }
  const capped = await eligible("capped", "another");
  check("suspended: the hard cap still holds", capped.ok === false);
  await setPlatformConfig({ ...DEFAULT_PLATFORM_CONFIG, overflowBilling: "live" });
}

// 7. One count: the usage line and the limit emails count seats, with live wording.
{
  const line = await getCustomerUsage("live", "starter");
  check("usage: counted in seats, at the limit they were told", line?.used === LIMIT && line?.allowed === LIMIT, JSON.stringify(line));
  check("usage: says it is charging", line?.overflow?.charging === true && line?.overflow?.feePercent === 12);
  const sent: string[] = [];
  const email = await checkCustomerLimitNotice("live", 99, async (kind, count, limit) => {
    sent.push(`${kind}:${count}/${limit}`);
  });
  check("limit email: reached, counted in seats against their limit", email === "reached" && sent[0] === `reached:${LIMIT}/${LIMIT}`, JSON.stringify(sent));
}

// 9. Overflow starts by itself: the first new customer at a full tenant with
// no terms, while charging, starts it, is let in, and the owner is told once.
{
  await fullTenant("auto");
  const first = await eligible("auto", "first-beyond");
  const t = await tenantDoc("auto");
  const startsAt = t.overflow?.startsAt?.toDate?.() as Date | undefined;
  check("at the limit: the new customer is let in", first.ok === true, JSON.stringify(first));
  check("at the limit: overflow is now live for them", first.ok && first.overflow?.state === "live");
  check("at the limit: their plan's rate and limit", t.overflow?.mode === "overflow" && t.overflow?.feePercent === 15 && t.overflow?.maxCustomers === LIMIT);
  check("at the limit: in force at once", startsAt !== undefined && Math.abs(startsAt.getTime() - Date.now()) < 60_000);
  const log = async () => (await adminDb.collection(TENANT_COLLECTIONS.billingTermsLog("auto")).get()).docs.map((d) => d.data());
  const after = await log();
  check("at the limit: logged as automatic", after.length === 1 && after[0].source === "auto" && after[0].by === "system");

  await Promise.all([eligible("auto", "second"), eligible("auto", "third")]);
  check("at the limit again: started once, logged once", (await log()).length === 1);

  // Two buyers arriving together at a tenant never started: one start.
  await fullTenant("auto-race");
  const both = await Promise.all([eligible("auto-race", "x"), eligible("auto-race", "y")]);
  const raceLog = (await adminDb.collection(TENANT_COLLECTIONS.billingTermsLog("auto-race")).get()).size;
  check("two at once: both let in", both.every((e) => e.ok));
  check("two at once: started once", raceLog === 1, String(raceLog));
}

// Not while only recording, and not for a tenant who chose the hard cap.
{
  await setPlatformConfig({ ...DEFAULT_PLATFORM_CONFIG, overflowBilling: "shadow" });
  await fullTenant("recording");
  const e = await eligible("recording");
  check("recording only: still turned away", e.ok === false);
  check("recording only: nothing started", (await tenantDoc("recording")).overflow === undefined);
  await setPlatformConfig({ ...DEFAULT_PLATFORM_CONFIG, overflowBilling: "live" });

  const capped = await eligible("capped");
  check("chose the hard cap: still turned away, nothing restarted", capped.ok === false && (await tenantDoc("capped")).overflow?.mode === "hard_cap");

  await adminDb.collection(COLLECTIONS.TENANTS).doc("on-paye").set({ slug: "on-paye", planId: "paye", businessName: "P" });
  check("no customer limit: nothing to start", (await startOverflowWithNotice({ tenantId: "on-paye" })).status === "skipped");
}

// 10. The statement: last month's, once.
{
  await overflowMonthRef("live", lagosMonths(now).previous).set({ overflowSales: 2, overflowCommissionKobo: 12_000 });
  const errors: string[] = [];
  const first = await sendDueOverflowStatements(now, errors);
  const second = await sendDueOverflowStatements(now, errors);
  check("statement: sent for last month", first === 1, `${first} ${JSON.stringify(errors)}`);
  check("statement: not sent twice", second === 0);
  check("statement: stamped", (await overflowMonthRef("live", lagosMonths(now).previous).get()).data()?.statementSentAt !== undefined);
}

// 11. Found in review: a booked move to the free plan does not drop the rate,
// and an overflow sale never costs less than the tenant's own plan rate.
{
  await plan("free", { monthlyFee: 0, platformFeePercent: 0, billingModel: "free", overflowFeePercent: null });
  await fullTenant("to-free", {
    platformFeePercent: 5,
    overflow: terms({ feePercent: 12 }),
    scheduledPlanChange: { planId: "free", planName: "free", effectiveAt: days(20), requestedAt: now, requestedBy: "u1", acceptFrozenLimits: false },
  });
  const e = await eligible("to-free");
  check("booked move to free: the rate stays theirs, never 0%", e.ok === true && e.overflow?.rate === 12, e.ok ? String(e.overflow?.rate) : "refused");

  await fullTenant("high-plan-rate", {
    platformFeePercent: 13,
    overflow: terms({ feePercent: 12 }),
    scheduledPlanChange: { planId: "paye", planName: "paye", effectiveAt: days(20), requestedAt: now, requestedBy: "u1", acceptFrozenLimits: false },
  });
  const h = await eligible("high-plan-rate");
  check("never below the plan rate", h.ok === true && h.overflow?.rate === 13, h.ok ? String(h.overflow?.rate) : "refused");
}

// 12. Found in review: the tally goes to the month fixed when fulfilment began,
// and records the rate charged.
{
  const decision = {
    mode: "live" as const, basis: "overflow" as const, seat: "none" as const, seatAfter: false,
    limit: LIMIT, seatsTaken: LIMIT, feePercent: 12, wouldBeCommissionKobo: 6000, intent: "reuse" as const, failed: false,
  };
  await adminDb.runTransaction((tx) =>
    applyCustomerBookkeeping(tx, {
      tenantId: "live", buyer: { uid: "straddler", email: "s@example.com" }, amountKobo: PRICE,
      seat: false, decision, charged: true, month: "2026-01",
    })
  );
  const jan = (await overflowMonthRef("live", "2026-01").get()).data();
  check("tally: in the month fulfilment began", jan?.overflowSales === 1, JSON.stringify(jan));
  check("tally: the rate charged is recorded", Array.isArray(jan?.ratesCharged) && jan.ratesCharged[0] === 12);
}

if (failed > 0) {
  console.error(`\n${failed} of ${total} failed.`);
  process.exit(1);
}
console.log(`\nAll ${total} cases passed.`);
process.exit(0);
