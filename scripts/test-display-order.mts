/**
 * The order a person drags a list into: the reading rules (`sortPlans`), and
 * writing it to Postgres. Runs on PGlite (scripts/test-db.mts), so no
 * database server and nothing outside this process is touched.
 *
 *   npm run test:display-order
 */
import { startTestDb } from "./test-db.mjs";

await startTestDb();
const { db } = await import("../lib/db");
const { plans, tenants } = await import("../lib/db-schema");
const { and, eq, sql } = await import("drizzle-orm");
const { writeDisplayOrder, nextDisplayPosition, StaleOrderError } = await import(
  "../lib/display-order-server"
);
const { sortPlans, applyDisplayOrder, sortByDisplayOrder } = await import("../lib/display-order");

let failed = 0;
let total = 0;
function check(name: string, got: unknown, want: unknown) {
  total += 1;
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) console.log(`      got:    ${JSON.stringify(got)}\n      wanted: ${JSON.stringify(want)}`);
}
async function rejectsStale(name: string, run: () => Promise<unknown>) {
  total += 1;
  try {
    await run();
    failed += 1;
    console.log(`FAIL  ${name} (it was accepted)`);
  } catch (error) {
    const ok = error instanceof StaleOrderError;
    if (!ok) failed += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : ` (${String(error)})`}`);
  }
}

// --- reading ---------------------------------------------------------------

const day = new Date("2026-11-01T10:00:00Z");
const later = new Date("2026-11-02T10:00:00Z");
const pricedPlan = (id: string, price: number, sortOrder?: number, createdAt = day) => ({
  id,
  price,
  createdAt,
  ...(sortOrder === undefined ? {} : { sortOrder }),
});
const ids = (list: { id: string }[]) => list.map((p) => p.id);

check(
  "never-placed plans list cheapest first",
  ids(sortPlans([pricedPlan("weekly", 5000), pricedPlan("hour", 200), pricedPlan("daily", 1000)])),
  ["hour", "daily", "weekly"]
);
check(
  "placed plans come first, in their positions, ahead of cheaper unplaced ones",
  ids(sortPlans([pricedPlan("new", 100), pricedPlan("b", 900, 1), pricedPlan("a", 5000, 0)])),
  ["a", "b", "new"]
);
check(
  "equal price falls back to the older plan first",
  ids(sortPlans([pricedPlan("second", 500, undefined, later), pricedPlan("first", 500)])),
  ["first", "second"]
);
check(
  "a JSON-round-tripped createdAt sorts the same as a Date",
  ids(sortPlans([pricedPlan("second", 500, undefined, later), { ...pricedPlan("first", 500), createdAt: day.toISOString() as unknown as Date }])),
  ["first", "second"]
);
check(
  "ties in position (billing plans left at 0) settle on the fallback, then the id",
  ids(sortByDisplayOrder([{ id: "z", sortOrder: 0 }, { id: "a", sortOrder: 0 }])),
  ["a", "z"]
);
check(
  "applying an order sets positions and leaves other items alone",
  applyDisplayOrder([{ id: "a" }, { id: "b" }, { id: "other", sortOrder: 7 }], ["b", "a"]),
  [{ id: "a", sortOrder: 1 }, { id: "b", sortOrder: 0 }, { id: "other", sortOrder: 7 }]
);

// --- writing ---------------------------------------------------------------

await db().insert(tenants).values({
  id: "t1",
  slug: "t1",
  businessName: "Test",
  ownerUid: "u1",
  ownerEmail: "owner@example.com",
  status: "active",
  planId: "p",
  platformFeePercent: 10,
  monthlyFee: 0,
});
const plan = (id: string, locationId: string, price: number) => ({
  id,
  tenantId: "t1",
  locationId,
  locationName: locationId,
  name: id,
  price,
  duration: "1h",
  routerDurationValue: 1,
  routerDurationUnit: "h",
  mikrotikProfile: "default",
  active: true,
});
await db().insert(plans).values([plan("hour", "main", 200), plan("daily", "main", 1000), plan("weekly", "main", 5000), plan("annex", "annex", 300)]);

const scope = { table: plans, where: and(eq(plans.tenantId, "t1"), eq(plans.locationId, "main")) };
const positions = async () =>
  Object.fromEntries(
    (await db().select({ id: plans.id, sortOrder: plans.sortOrder }).from(plans).orderBy(plans.id)).map((r) => [r.id, r.sortOrder]),
  );
// xmin is the transaction that last wrote the row: unchanged means not rewritten.
const version = async (id: string) =>
  (await db().select({ v: sql<string>`xmin::text` }).from(plans).where(eq(plans.id, id)))[0].v;

check("a never-ordered location has no next position", await nextDisplayPosition(scope), null);

await writeDisplayOrder(scope, ["weekly", "hour", "daily"]);
check("the order is written as 0..n-1", await positions(), { annex: null, daily: 2, hour: 1, weekly: 0 });
check("another location's plans are untouched", (await positions()).annex, null);
check("once ordered, the next position is last", await nextDisplayPosition(scope), 3);

const before = await version("weekly");
await writeDisplayOrder(scope, ["weekly", "daily", "hour"]);
check("a plan whose position did not change is not rewritten", await version("weekly"), before);

await rejectsStale("an order missing a plan is refused", () => writeDisplayOrder(scope, ["weekly", "daily"]));
await rejectsStale("an order naming another location's plan is refused", () =>
  writeDisplayOrder(scope, ["weekly", "daily", "annex"]),
);
await rejectsStale("an order naming a plan twice is refused", () =>
  writeDisplayOrder(scope, ["weekly", "daily", "daily"]),
);
await db().insert(plans).values(plan("monthly", "main", 15000));
await rejectsStale("an order from before a plan was added is refused", () =>
  writeDisplayOrder(scope, ["weekly", "daily", "hour"]),
);
check("a refused order writes nothing", await positions(), { annex: null, daily: 1, hour: 2, monthly: null, weekly: 0 });

if (failed > 0) {
  console.error(`\n${failed} of ${total} failed.`);
  process.exit(1);
}
console.log(`\nAll ${total} cases passed.`);
process.exit(0);
