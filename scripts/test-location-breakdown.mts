/**
 * The "By location" card's arithmetic (lib/location-breakdown.ts).
 *
 * Pinned: stored days and the live tail add up per location; a stored day
 * with sales but no breakdown (stored before it existed) makes the stored
 * part unknown rather than short; a day with no sales needs none; every
 * location gets a row, zero included, and a deleted one keeps its sales.
 * Only the cases that never reach the database are run here.
 *
 * Run: npm run test:location-breakdown
 */
const {
  addLocationFlows,
  monthByLocation,
  rankLocations,
  sumStoredLocations,
} = await import("../lib/location-breakdown");

let failed = 0;
function check(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) console.log(`      got:    ${JSON.stringify(got)}\n      wanted: ${JSON.stringify(want)}`);
}

const flow = (onlineKobo: number, cashKobo = 0, vouchersSold = 1) => ({ onlineKobo, cashKobo, vouchersSold });
const day = (byLocation?: Record<string, ReturnType<typeof flow>>) => {
  const total = addLocationFlows(byLocation);
  const sum = Object.values(total).reduce(
    (s, f) => ({ onlineKobo: s.onlineKobo + f.onlineKobo, cashKobo: s.cashKobo + f.cashKobo, vouchersSold: s.vouchersSold + f.vouchersSold }),
    flow(0, 0, 0)
  );
  return byLocation ? { ...sum, byLocation } : sum;
};

// --- adding up ---------------------------------------------------------------
check(
  "flows add per location",
  addLocationFlows({ a: flow(100) }, { a: flow(50, 20), b: flow(5) }),
  { a: flow(150, 20, 2), b: flow(5) }
);
check("nothing adds to nothing", addLocationFlows(), {});

check(
  "stored days sum their breakdowns",
  sumStoredLocations([day({ a: flow(100) }), undefined, day({ a: flow(1), b: flow(2) })]),
  { a: flow(101, 0, 2), b: flow(2) }
);
check(
  "a day with sales and no breakdown makes the stored part unknown",
  sumStoredLocations([day({ a: flow(100) }), { onlineKobo: 500, cashKobo: 0, vouchersSold: 3 }]),
  null
);
check(
  "a day with no sales needs no breakdown",
  sumStoredLocations([day({ a: flow(100) }), { onlineKobo: 0, cashKobo: 0, vouchersSold: 0 }]),
  { a: flow(100) }
);
check(
  "cash alone is a sale",
  sumStoredLocations([{ onlineKobo: 0, cashKobo: 300, vouchersSold: 0 }]),
  null
);

// --- the current month: stored days, then the caller's live tail -------------
const days = { "01": day({ a: flow(100) }), "02": day({ b: flow(40) }), "03": day({ a: flow(999) }) };
check(
  "current month: stored days before the tail plus the tail",
  await monthByLocation({
    tenantId: "t",
    month: "2026-12",
    days,
    // Live from the 3rd: day 3's stored row must not be counted twice.
    live: { fromKey: "2026-12-03", byLocation: { a: flow(7), c: flow(3) } },
  }),
  { a: flow(107, 0, 2), b: flow(40), c: flow(3) }
);
check(
  "past month: every stored day",
  await monthByLocation({ tenantId: "t", month: "2026-11", days }),
  { a: flow(1099, 0, 2), b: flow(40) }
);

// --- ranking -------------------------------------------------------------------
const ranked = rankLocations({ b: flow(500), a: flow(500, 0, 3), gone: flow(10) }, [
  { id: "a", name: "Alpha" },
  { id: "b", name: "Beta" },
  { id: "z", name: "Zero" },
]);
check(
  "highest revenue first, vouchers break a tie, zero locations kept, deleted ones named",
  ranked.map((r) => [r.name, r.removed, r.flow.onlineKobo]),
  [["Alpha", false, 500], ["Beta", false, 500], ["Removed location", true, 10], ["Zero", false, 0]]
);

console.log(failed ? `\n${failed} failed` : "\nAll passed");
process.exit(failed ? 1 : 0);
