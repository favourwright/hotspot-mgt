/**
 * Overflow billing's rules without Firestore (lib/overflow.ts): which sale is
 * within the customer limit and which beyond it, what happens to the buyer's
 * seat, when the claim needs the lock, and which overflow rates a plan may
 * have. The Firestore half is test-seat-race.mts.
 *
 * The cases worth keeping if this is ever trimmed: `null` is unlimited, never
 * zero; a free plan never overflows; and a sale beyond the limit writes
 * `seatHeld: false`, or a lapsed seat would count its holder again.
 *
 * Run: npm run test:overflow-classify
 */
import { planBullets } from "../lib/billing-plan-display";
import {
  rateLabel,
  isPayePlan,
  overflowCardLine,
  overflowOffered,
  signupOverflowTerms,
  chargedCommission,
  lagosMonths,
  monthLabel,
  nextPlanUp,
  overflowRate,
  sellsBeyondLimit,
  generatedCodesNote,
  OVERFLOW_TERMS_VERSION,
  parseOverflowTerms,
  shadowSummaryNote,
  startsAtIfAhead,
  tenantOverflowState,
  termsAfterPlanChange,
  upgradeNote,
  assignInitialSeats,
  classifySale,
  holdsLiveSeat,
  needsSeatLock,
  overflowCommissionKobo,
  overflowRateFloor,
  overflowRateProblem,
  seatAfterSale,
  SEAT_LOCK_MARGIN,
} from "../lib/overflow";

let failed = 0;
let total = 0;
function check(name: string, got: unknown, want: unknown) {
  total += 1;
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(66)} ${JSON.stringify(got)}`);
  if (!ok) console.log(`      wanted: ${JSON.stringify(want)}`);
}

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-29T12:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const capped = { limit: 100, freePlan: false, overflowFeePercent: 12 };

/* ------------------------------------------------------------ classify */

check("unlimited: always the plan rate, no seat to track",
  classifySale({ ...capped, limit: null, buyerHasSeat: false, seatsTaken: 5000 }),
  { basis: "plan", seat: "none", feePercent: null });
check("seat holder at a full tenant: within the limit",
  classifySale({ ...capped, buyerHasSeat: true, seatsTaken: 100 }),
  { basis: "plan", seat: "keep", feePercent: null });
check("room: takes a seat",
  classifySale({ ...capped, buyerHasSeat: false, seatsTaken: 99 }),
  { basis: "plan", seat: "take", feePercent: null });
check("the last seat: taken",
  classifySale({ ...capped, limit: 1, buyerHasSeat: false, seatsTaken: 0 }),
  { basis: "plan", seat: "take", feePercent: null });
check("full: beyond the limit at the plan's overflow rate",
  classifySale({ ...capped, buyerHasSeat: false, seatsTaken: 100 }),
  { basis: "overflow", seat: "none", feePercent: 12 });
check("over full (seats freed late): still beyond the limit",
  classifySale({ ...capped, buyerHasSeat: false, seatsTaken: 101 }),
  { basis: "overflow", seat: "none", feePercent: 12 });
check("full on a hard-cap plan: beyond the limit, no rate",
  classifySale({ ...capped, overflowFeePercent: null, buyerHasSeat: false, seatsTaken: 100 }),
  { basis: "overflow", seat: "none", feePercent: null });
check("full on a free plan: never overflow",
  classifySale({ ...capped, freePlan: true, buyerHasSeat: false, seatsTaken: 100 }),
  { basis: "plan", seat: "none", feePercent: null });
check("limit 0 is a limit, not unlimited",
  classifySale({ ...capped, limit: 0, buyerHasSeat: false, seatsTaken: 0 }),
  { basis: "overflow", seat: "none", feePercent: 12 });

/* ------------------------------------------------------------ seats */

check("live seat: held and bought in the window", holdsLiveSeat({ seatHeld: true, lastPurchaseAt: ago(3) }, NOW), true);
check("lapsed seat: held but last bought 31 days ago", holdsLiveSeat({ seatHeld: true, lastPurchaseAt: ago(31) }, NOW), false);
check("active but never seated", holdsLiveSeat({ seatHeld: false, lastPurchaseAt: ago(1) }, NOW), false);
check("no customer document", holdsLiveSeat(null, NOW), false);
check("field absent on an old document", holdsLiveSeat({ lastPurchaseAt: ago(1) }, NOW), false);

check("seat after keep: true", seatAfterSale("keep", false), true);
check("seat after take: true", seatAfterSale("take", false), true);
check("seat after overflow: false, so a stale seat is not revived", seatAfterSale("none", false), false);
check("seat after a failed decision: left alone", seatAfterSale("take", true), null);

/* ------------------------------------------------------------ the lock */

check("far from the limit: no lock", needsSeatLock(100 - SEAT_LOCK_MARGIN - 1, 100), false);
check("at the margin: lock", needsSeatLock(100 - SEAT_LOCK_MARGIN, 100), true);
check("full: lock", needsSeatLock(100, 100), true);
check("a limit smaller than the margin: always lock", needsSeatLock(0, 5), true);

/* ------------------------------------------------------------ commission */

check("overflow commission at 12% of N500", overflowCommissionKobo(50_000, 12), 6000);
check("rounded to the kobo", overflowCommissionKobo(33_333, 10), 3333);
check("no rate: no commission", overflowCommissionKobo(50_000, null), null);

/* ------------------------------------------------------------ rates */

const plans = [
  { id: "starter", active: true, monthlyFee: 500_000, platformFeePercent: 0, billingModel: "flat" },
  { id: "paye", active: true, monthlyFee: 0, platformFeePercent: 10, billingModel: "usage" },
  { id: "old-paye", active: false, monthlyFee: 0, platformFeePercent: 15, billingModel: "usage" },
  { id: "free", active: true, monthlyFee: 0, platformFeePercent: 0, billingModel: "free" },
];
check("floor: the active PAYE rate", overflowRateFloor(plans), 10);
check("floor: an archived PAYE plan does not count", overflowRateFloor(plans.filter((p) => p.id !== "paye")), 0);
check("rate at the floor: fine", overflowRateProblem({ overflowFeePercent: 10, billingModel: "flat", floor: 10 }), null);
check("hard cap: always fine", overflowRateProblem({ overflowFeePercent: null, billingModel: "flat", floor: 10 }), null);
check("rate below PAYE: refused",
  overflowRateProblem({ overflowFeePercent: 8, billingModel: "flat", floor: 10 })?.includes("10%") ?? false, true);
check("a free plan with a rate: refused",
  overflowRateProblem({ overflowFeePercent: 20, billingModel: "free", floor: 10 }) !== null, true);

/* ------------------------------------------------------------ backfill */

const joined = [
  { uid: "c", joinedAt: ago(10) },
  { uid: "a", joinedAt: ago(30) },
  { uid: "b", joinedAt: ago(20) },
  { uid: "d", joinedAt: null },
];
check("first seats: earliest to join, up to the limit", [...assignInitialSeats(joined, 2)].sort(), ["a", "b"]);
check("first seats: no join date goes last", [...assignInitialSeats(joined, 4)].includes("d"), true);
check("first seats: limit 0 seats nobody", assignInitialSeats(joined, 0).size, 0);
check("first seats: room for all", assignInitialSeats(joined, 10).size, 4);

/* ------------------------------------------------------------ terms */

const terms = (over: Record<string, unknown> = {}) =>
  parseOverflowTerms({ mode: "overflow", feePercent: 12, maxCustomers: 100, termsVersion: "v", startsAt: ago(-5), ...over });
const started = terms({ startsAt: ago(1) });

check("terms: unreadable mode is no terms", parseOverflowTerms({ mode: "maybe" }), null);
check("terms: absent is no terms", parseOverflowTerms(null), null);
check("terms: a Firestore timestamp is read",
  parseOverflowTerms({ mode: "hard_cap", startsAt: { toDate: () => ago(2) } })?.startsAt?.toISOString(), ago(2).toISOString());

check("state: platform off", tenantOverflowState({ platform: "off", terms: started, now: NOW }), "off");
check("state: platform shadow, whatever the tenant", tenantOverflowState({ platform: "shadow", terms: started, now: NOW }), "shadow");
check("state: suspended sells at the plan rate", tenantOverflowState({ platform: "suspended", terms: started, now: NOW }), "suspended");
check("state: live, start date passed", tenantOverflowState({ platform: "live", terms: started, now: NOW }), "live");
check("state: live, before the start date: still only recorded",
  tenantOverflowState({ platform: "live", terms: terms(), now: NOW }), "shadow");
check("state: live, never told: only recorded", tenantOverflowState({ platform: "live", terms: null, now: NOW }), "shadow");
check("state: live, chose the hard cap", tenantOverflowState({ platform: "live", terms: terms({ mode: "hard_cap", startsAt: ago(1) }), now: NOW }), "hard_cap");
check("state: live, plan has no overflow fee", tenantOverflowState({ platform: "live", terms: terms({ feePercent: null, startsAt: ago(1) }), now: NOW }), "hard_cap");

const moved = termsAfterPlanChange(started!, { overflowFeePercent: 15, billingModel: "flat", limits: { maxCustomers: 300 } });
check("plan change: the new plan's rate and limit", [moved.feePercent, moved.maxCustomers], [15, 300]);
check("plan change: the owner's choice and start date kept", [moved.mode, moved.startsAt?.toISOString()], ["overflow", ago(1).toISOString()]);
check("plan change: today's terms version", moved.termsVersion, OVERFLOW_TERMS_VERSION);
check("plan change to a free plan: no overflow fee",
  termsAfterPlanChange(started!, { overflowFeePercent: 15, billingModel: "free", limits: { maxCustomers: 50 } }).feePercent, null);

check("starts ahead: shown", startsAtIfAhead(terms(), NOW)?.toISOString(), ago(-5).toISOString());
check("started: not shown", startsAtIfAhead(started, NOW), null);

/* ------------------------------------------------------------ what tenants are told */

check("generated codes: has some", generatedCodesNote("generate").includes("still work for new customers"), true);
check("generated codes: none left says credits", generatedCodesNote("buy_credits").includes("buy credits"), true);
check("generated codes: no addon names it", generatedCodesNote("addon").includes("Voucher Generation addon"), true);

check("summary: their sales and what it would have been",
  shadowSummaryNote({ periodLabel: "the last 30 days", overflowSales: 23, wouldBeCommissionKobo: 414_000, refusals: 9, feePercent: 12 }),
  "In the last 30 days, 23 sales came from customers beyond your limit. At 12%, that would have been ₦4,140.00. 9 new customers were turned away before they could pay.");
check("summary: one sale, one refusal, singular",
  shadowSummaryNote({ periodLabel: "November", overflowSales: 1, wouldBeCommissionKobo: 6000, refusals: 1, feePercent: 12 }),
  "In November, 1 sale came from customers beyond your limit. At 12%, that would have been ₦60.00. 1 new customer was turned away before they could pay.");
check("summary: none at all",
  shadowSummaryNote({ periodLabel: "November", overflowSales: 0, wouldBeCommissionKobo: 0, refusals: 0, feePercent: 12 }),
  "In November, no sales came from customers beyond your limit.");

check("upgrade: costs less than the overflow",
  upgradeNote({ overflowCommissionKobo: 800_000, next: { name: "Business", monthlyFee: 1_100_000, extraFeeKobo: 600_000 } }).startsWith("That is more than moving to Business"), true);
check("upgrade: costs more than the overflow",
  upgradeNote({ overflowCommissionKobo: 100_000, next: { name: "Business", monthlyFee: 1_100_000, extraFeeKobo: 600_000 } }).startsWith("Moving to Business costs"), true);
check("upgrade: no bigger plan, still a true sentence",
  upgradeNote({ overflowCommissionKobo: 100_000, next: null }).includes("while you are over your limit"), true);

/* ------------------------------------------------------------ live */

check("suspended: a tenant who chose the hard cap keeps it",
  tenantOverflowState({ platform: "suspended", terms: terms({ mode: "hard_cap", startsAt: ago(1) }), now: NOW }), "hard_cap");
check("suspended: before the start date, still only recorded",
  tenantOverflowState({ platform: "suspended", terms: terms(), now: NOW }), "shadow");
check("sells beyond the limit: live", sellsBeyondLimit("live"), true);
check("sells beyond the limit: suspended, at the plan rate", sellsBeyondLimit("suspended"), true);
check("sells beyond the limit: not at a hard cap", sellsBeyondLimit("hard_cap"), false);
check("sells beyond the limit: not in shadow", sellsBeyondLimit("shadow"), false);

check("rate: their own", overflowRate({ termsRate: 12, bookedPlanRate: null, planRate: 0 }), 12);
check("rate: a booked PAYE move with a lower rate wins", overflowRate({ termsRate: 12, bookedPlanRate: 10, planRate: 0 }), 10);
check("rate: a booked move never raises it", overflowRate({ termsRate: 12, bookedPlanRate: 15, planRate: 0 }), 12);
check("rate: never below their own plan's commission", overflowRate({ termsRate: 12, bookedPlanRate: 10, planRate: 11 }), 11);
check("paye: a commission plan with no fee", isPayePlan({ monthlyFee: 0, platformFeePercent: 10, billingModel: "usage" }), true);
check("paye: the free plan is not PAYE, so a booked move to it cannot drop the rate",
  isPayePlan({ monthlyFee: 0, platformFeePercent: 0, billingModel: "free" }), false);
check("paye: no commission is not PAYE", isPayePlan({ monthlyFee: 0, platformFeePercent: 0, billingModel: "usage" }), false);

const decision = (over: Record<string, unknown> = {}) => ({ failed: false, mode: "live", basis: "overflow" as const, feePercent: 12, ...over });
check("charged: live and beyond the limit", chargedCommission(decision(), 0), { platformFeePercent: 12, commissionBasis: "overflow" });
check("charged: within the limit is the plan rate", chargedCommission(decision({ basis: "plan" }), 3), { platformFeePercent: 3, commissionBasis: "plan" });
check("charged: shadow is never charged", chargedCommission(decision({ mode: "shadow" }), 3), { platformFeePercent: 3, commissionBasis: "plan" });
check("charged: suspended is the plan rate", chargedCommission(decision({ mode: "suspended" }), 3), { platformFeePercent: 3, commissionBasis: "plan" });
check("charged: a failed decision is the plan rate", chargedCommission(decision({ failed: true }), 3), { platformFeePercent: 3, commissionBasis: "plan" });
check("charged: no rate is the plan rate", chargedCommission(decision({ feePercent: null }), 3), { platformFeePercent: 3, commissionBasis: "plan" });
check("charged: no decision is the plan rate", chargedCommission(null, 3), { platformFeePercent: 3, commissionBasis: "plan" });

const tiers = [
  { id: "starter", active: true, billingModel: "flat", monthlyFee: 500_000, limits: { maxCustomers: 100 } },
  { id: "growth", active: true, billingModel: "flat", monthlyFee: 1_100_000, limits: { maxCustomers: 300 } },
  { id: "business", active: true, billingModel: "flat", monthlyFee: 2_500_000, limits: { maxCustomers: null } },
  { id: "old", active: false, billingModel: "flat", monthlyFee: 700_000, limits: { maxCustomers: 500 } },
  { id: "paye", active: true, billingModel: "usage", monthlyFee: 0, limits: { maxCustomers: null } },
];
check("next plan up: the cheapest bigger one", nextPlanUp(tiers, tiers[0])?.id, "growth");
check("next plan up: unlimited counts as bigger", nextPlanUp(tiers, tiers[1])?.id, "business");
check("next plan up: none above the top", nextPlanUp(tiers, tiers[2]), null);

check("months: November in Lagos", lagosMonths(new Date("2026-11-29T12:00:00Z")), { current: "2026-11", previous: "2026-10", sinceLabel: "the period since 1 October" });
check("months: January wraps to December", lagosMonths(new Date("2027-01-05T12:00:00Z")).previous, "2026-12");
check("months: 23:30 UTC on the 31st is already the 1st in Lagos", lagosMonths(new Date("2026-12-31T23:30:00Z")).current, "2027-01");
check("month label", monthLabel("2026-11"), "November 2026");

/* ------------------------------------------------------------ new signups */

check("offered: not while off", overflowOffered("off"), false);
check("offered: not while only recording", overflowOffered("shadow"), false);
check("offered: once charging", overflowOffered("live"), true);
check("offered: while suspended", overflowOffered("suspended"), true);

const growthPlan = { billingModel: "flat", overflowFeePercent: 12, limits: { maxCustomers: 300 } };
check("card line: says the limit and the rate", overflowCardLine(growthPlan), "Past 300 customers, keep selling: 12% of those sales");
check("card line: none on a hard-cap plan", overflowCardLine({ ...growthPlan, overflowFeePercent: null }), null);
check("card line: none with no customer limit", overflowCardLine({ ...growthPlan, limits: { maxCustomers: null } }), null);
check("card line: none on a free plan", overflowCardLine({ ...growthPlan, billingModel: "free" }), null);

const signed = signupOverflowTerms(growthPlan, NOW);
check("signup: keep selling, at the plan's terms, from now",
  [signed?.mode, signed?.feePercent, signed?.maxCustomers, signed?.startsAt?.toISOString()],
  ["overflow", 12, 300, NOW.toISOString()]);
check("signup: no terms on a hard-cap plan", signupOverflowTerms({ ...growthPlan, overflowFeePercent: null }, NOW), null);

const cardPlan = {
  limits: { maxLocations: 2, maxRouters: 2, maxCustomers: 300, maxGeneratedVouchers: 0 },
  features: { customBranding: false, prioritySupport: false },
  featureList: ["Marketing bullet"],
};
const withLine = planBullets(cardPlan, "OVERFLOW");
check("pricing card: the overflow line sits after the limits, before the marketing bullets",
  withLine.indexOf("OVERFLOW") === withLine.indexOf("Marketing bullet") - 1 && withLine.indexOf("OVERFLOW") > 0, true);
check("pricing card: without it, nothing changes", planBullets(cardPlan).includes("OVERFLOW"), false);

/* ------------------------------------------------------------ the statement's rate */

check("statement rate: the one charged that month", rateLabel([12, 12, 12], 15), "12");
check("statement rate: two rates in one month", rateLabel([15, 12], 15), "12 and 15");
check("statement rate: three", rateLabel([10, 15, 12], null), "10, 12 and 15");
check("statement rate: none recorded, today's terms", rateLabel([], 12), "12");
check("statement rate: none at all is never 0%", rateLabel([], null), "your overflow");

if (failed > 0) {
  console.error(`\n${failed} of ${total} failed.`);
  process.exit(1);
}
console.log(`\nAll ${total} cases passed.`);
