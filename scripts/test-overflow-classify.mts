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
import {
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

if (failed > 0) {
  console.error(`\n${failed} of ${total} failed.`);
  process.exit(1);
}
console.log(`\nAll ${total} cases passed.`);
