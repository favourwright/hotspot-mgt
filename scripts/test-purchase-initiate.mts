/**
 * Server-side checkout: which charges are honoured, and on whose say-so.
 *
 * Each case here is a way money could move wrongly and look fine. A
 * charge with no checkout record treated as legacy forever means
 * enforcement never starts. Deciding "legacy" from the millis inside the
 * reference means a backdated reference walks through, because the browser
 * used to choose it. An amount checked against today's plan price instead
 * of the agreed one refuses a customer who paid exactly what they were
 * quoted.
 *
 * Run: npm run test:purchase-initiate
 */
import {
  agreedCommission,
  chargeAuthority,
  newPurchaseReference,
  pendingMismatch,
} from "../lib/charge-authority";
import { saleShares } from "../lib/processing-fees";
import { resumeRefusal, RESUME_WINDOW_MS } from "../lib/checkout-resume";
import { rateLimit, resetRateLimits } from "../lib/rate-limit";

let failed = 0;
let total = 0;

function check(name: string, got: unknown, want: unknown) {
  total += 1;
  const ok = String(got) === String(want);
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(70)} ${String(got)}`);
  if (!ok) console.log(`      wanted: ${String(want)}`);
}

const CUTOVER = new Date("2026-10-30T09:00:00.000Z");
const BEFORE = "2026-10-30T08:59:59.000Z";
const AFTER = "2026-10-30T09:00:01.000Z";

/* ------------------------------------------------ who decides the sale */

check("a checkout record always decides, before cutover",
  chargeAuthority({ hasPendingRecord: true, paidAt: BEFORE, cutoverAt: CUTOVER }), "pending");
check("a checkout record always decides, after cutover",
  chargeAuthority({ hasPendingRecord: true, paidAt: AFTER, cutoverAt: CUTOVER }), "pending");
check("a checkout record decides even with enforcement off",
  chargeAuthority({ hasPendingRecord: true, paidAt: AFTER, cutoverAt: null }), "pending");

check("no record, enforcement off: honoured as before",
  chargeAuthority({ hasPendingRecord: false, paidAt: AFTER, cutoverAt: null }), "legacy");
check("no record, paid before cutover: honoured (old tab)",
  chargeAuthority({ hasPendingRecord: false, paidAt: BEFORE, cutoverAt: CUTOVER }), "legacy");
check("no record, paid after cutover: review",
  chargeAuthority({ hasPendingRecord: false, paidAt: AFTER, cutoverAt: CUTOVER }), "unauthorised");
check("no record, paid at the cutover instant: review",
  chargeAuthority({ hasPendingRecord: false, paidAt: CUTOVER.toISOString(), cutoverAt: CUTOVER }), "unauthorised");
check("no record, no paid time, enforcement on: review, never assume old",
  chargeAuthority({ hasPendingRecord: false, paidAt: null, cutoverAt: CUTOVER }), "unauthorised");
check("no record, garbage paid time, enforcement on: review",
  chargeAuthority({ hasPendingRecord: false, paidAt: "not a date", cutoverAt: CUTOVER }), "unauthorised");
check("accepts a Date for paid time",
  chargeAuthority({ hasPendingRecord: false, paidAt: new Date(BEFORE), cutoverAt: CUTOVER }), "legacy");

// The reference is not consulted at all. A backdated one (millis from a
// year ago, chosen by a browser) changes nothing: only the gateway's paid time
// counts. This is a property of the signature, asserted so nobody "helps"
// by adding the reference later.
check("decision takes no reference argument",
  chargeAuthority.length, 1);

/* ------------------------------------------------ does it match */

const pending = { amountKobo: 50750, currency: "NGN" };

check("exact match is no mismatch",
  pendingMismatch(pending, { amount: 50750, currency: "NGN" }), null);
check("one kobo short is an amount mismatch",
  pendingMismatch(pending, { amount: 50749, currency: "NGN" })?.kind, "amount_mismatch");
check("overpaid is still a mismatch, not a bonus",
  pendingMismatch(pending, { amount: 60000, currency: "NGN" })?.kind, "amount_mismatch");
check("wrong currency is reported as currency, not amount",
  pendingMismatch(pending, { amount: 50750, currency: "USD" })?.kind, "currency_mismatch");
check("wrong currency and amount: currency first",
  pendingMismatch(pending, { amount: 1, currency: "GHS" })?.kind, "currency_mismatch");

/* ------------------------------------------------ references */

const ref = newPurchaseReference(1761818400000, "0123456789abcdef");
check("reference keeps the hs_<millis>_<suffix> shape", ref, "hs_1761818400000_0123456789abcdef");
// lib/transactions.ts splits payment ids on the FIRST underscore; a suffix
// containing one would break paging on the transactions page.
check("splitting on the first underscore recovers the millis",
  Number(ref.slice(3).split("_")[0]), 1761818400000);
check("suffix has no underscore", ref.split("_").length, 3);
check("matches the pending-record lookup pattern",
  /^hs_\d+_[0-9a-f]{16}$/.test(ref), true);

let threw = false;
try {
  newPurchaseReference(1, "XYZ_not_hex_____");
} catch {
  threw = true;
}
check("refuses a non-hex suffix", threw, true);

/* ------------------------------------------------ rate limit */

resetRateLimits();
const LIMIT = { max: 3, windowMs: 60_000 };
const t0 = 1_000_000;
check("1st within limit", rateLimit("u1", LIMIT, t0).ok, true);
check("2nd within limit", rateLimit("u1", LIMIT, t0 + 1).ok, true);
check("3rd within limit", rateLimit("u1", LIMIT, t0 + 2).ok, true);
const blocked = rateLimit("u1", LIMIT, t0 + 3);
check("4th refused", blocked.ok, false);
check("retry-after points at the oldest hit leaving the window", blocked.retryAfterMs, 60_000 - 3);
check("another buyer is unaffected", rateLimit("u2", LIMIT, t0 + 3).ok, true);
check("allowed again once the window slides",
  rateLimit("u1", LIMIT, t0 + 60_001).ok, true);

// Bounded: flooding with keys must not grow memory without limit. The
// oldest key is dropped, so it starts fresh.
resetRateLimits();
rateLimit("first", { max: 1, windowMs: 60_000 }, t0);
for (let i = 0; i < 10_000; i += 1) rateLimit(`k${i}`, LIMIT, t0);
check("oldest key evicted under a flood, so it is allowed again",
  rateLimit("first", { max: 1, windowMs: 60_000 }, t0).ok, true);

/* ------------------------------------- the commission a sale is held to */

// The checkout's rate decides, whatever the tenant's rate is by the time the
// payment lands: a plan change mid-payment must not read as a mismatch.
check("checkout rate wins over a changed tenant rate",
  agreedCommission({ platformFeePercent: 10, commissionBasis: "plan" }, 0).platformFeePercent, 10);
check("checkout rate of 0 is a rate, not missing",
  agreedCommission({ platformFeePercent: 0, commissionBasis: "plan" }, 10).platformFeePercent, 0);
check("checkout basis is kept",
  agreedCommission({ platformFeePercent: 10, commissionBasis: "plan" }, 0).commissionBasis, "plan");
check("record from before the rate was stored: tenant rate",
  agreedCommission({ platformFeePercent: null, commissionBasis: null }, 7).platformFeePercent, 7);
check("record with the field absent: tenant rate",
  agreedCommission({}, 7).platformFeePercent, 7);
check("no record at all (legacy or override): tenant rate",
  agreedCommission(null, 7).platformFeePercent, 7);
check("no record: basis is plan",
  agreedCommission(null, 7).commissionBasis, "plan");
check("a non-finite stored rate is not trusted",
  agreedCommission({ platformFeePercent: Number.NaN }, 7).platformFeePercent, 7);

// End to end through the split rule: split at 10% at checkout, tenant moved
// to a 0% plan before verify. Expected share from the record matches what was
// sent; from the tenant's new rate it would not (the alert this removes).
{
  const split = { amountKobo: 50750, priceKobo: 50000, feeKobo: 750, bearer: "platform" as const, tenantFeeKobo: 0 };
  const sent = saleShares({ ...split, platformFeePercent: 10 }).tenantShareKobo;
  const held = saleShares({
    ...split,
    platformFeePercent: agreedCommission({ platformFeePercent: 10, commissionBasis: "plan" }, 0).platformFeePercent,
  }).tenantShareKobo;
  const fromTenantNow = saleShares({ ...split, platformFeePercent: 0 }).tenantShareKobo;
  check("rate change mid-payment: expected share matches the split sent", held, sent);
  check("rate change mid-payment: the old rule would have mismatched", fromTenantNow !== sent, true);
}

/* ------------------------------------------ resuming a checkout the provider never answered */
// On 2026-11-27 one buyer's seven taps left seven references while Monnify was
// silent. A tap may now resume the earlier one, but only when it is exactly
// the checkout the record agreed to: anything else is a new checkout.
{
  const NOW = new Date("2026-11-27T19:30:00.000Z");
  const facts = {
    tenantId: "t1", userId: "u1", userEmail: "b@example.com", planId: "p1", locationId: "l1",
    intent: "fresh" as const, deviceMac: null, deviceIp: null, amountKobo: 200_000, priceKobo: 200_000, feeKobo: 0,
    platformShareKobo: 20_000, platformFeePercent: 10, commissionBasis: "plan" as const, overflowDecision: null,
    currency: "NGN" as const, payeeReference: "payee-1", bearer: "platform" as const, tenantFeeKobo: 0,
  };
  const stored = { ...facts, createdAt: new Date("2026-11-27T19:27:00.000Z"), startUnclearAt: new Date("2026-11-27T19:27:10.000Z") };

  check("resume: the same checkout, unanswered, minutes ago", resumeRefusal(stored, facts, NOW), null);
  check("resume: no such record", resumeRefusal(null, facts, NOW), "no such checkout");
  check("resume: a start that got a checkout may have been paid", resumeRefusal({ ...stored, startUnclearAt: null }, facts, NOW), "its start did not fail unclearly");
  check("resume: another buyer's checkout", resumeRefusal(stored, { ...facts, userId: "u2" }, NOW), "userId changed");
  check("resume: the tenant's payment fee changed (the rate was edited)", resumeRefusal(stored, { ...facts, tenantFeeKobo: 1_500 }, NOW), "tenantFeeKobo changed");
  check("resume: the price changed", resumeRefusal(stored, { ...facts, amountKobo: 250_000, priceKobo: 250_000 }, NOW), "amountKobo changed");
  check("resume: the rate changed", resumeRefusal(stored, { ...facts, platformFeePercent: 8 }, NOW), "platformFeePercent changed");
  check("resume: a different device", resumeRefusal(stored, { ...facts, deviceMac: "AA:BB:CC:DD:EE:FF" }, NOW), "deviceMac changed");
  check("resume: a different plan", resumeRefusal(stored, { ...facts, planId: "p2" }, NOW), "planId changed");
  check("resume: an unrecorded field reads the same as null", resumeRefusal({ ...stored, deviceIp: undefined as unknown as null }, facts, NOW), null);
  check("resume: too long ago", resumeRefusal(stored, facts, new Date(stored.createdAt.getTime() + RESUME_WINDOW_MS + 1)), "too old");
  check(
    "resume: the overflow decision compared by value",
    resumeRefusal({ ...stored, overflowDecision: { seat: "take" } as never }, { ...facts, overflowDecision: { seat: "none" } as never }, NOW),
    "overflowDecision changed"
  );
}

console.log(`\n${total - failed}/${total} passed`);
if (failed > 0) process.exit(1);
