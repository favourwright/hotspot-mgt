/**
 * The order plans are shown in, and writing the order an owner dragged them
 * into.
 *
 * The reading rules are pure: placed plans first, in their positions, then
 * the never-placed ones cheapest first, with nothing left to Firestore's
 * return order. The writing half needs a real Firestore, because what it
 * guards against is a list that changed between the page loading and the
 * drop: so this runs against the emulator and refuses to run anywhere else.
 *
 *   npm run test:display-order
 */
import { generateKeyPairSync } from "node:crypto";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  console.error("Refusing to run: FIRESTORE_EMULATOR_HOST is not set. Use `npm run test:display-order`.");
  process.exit(1);
}

process.env.FIREBASE_ADMIN_PROJECT_ID = "demo-display-order";
process.env.FIREBASE_ADMIN_CLIENT_EMAIL = "test@demo-display-order.iam.gserviceaccount.com";
process.env.FIREBASE_ADMIN_PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

await fetch(
  `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-display-order/databases/(default)/documents`,
  { method: "DELETE" }
);

const { adminDb } = await import("../lib/firebase-admin");
const { sortPlans, applyDisplayOrder, sortByDisplayOrder } = await import("../lib/display-order");
const { writeDisplayOrder, nextDisplayPosition, StaleOrderError } = await import(
  "../lib/display-order-server"
);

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

// --- reading -------------------------------------------------------------

const day = new Date("2026-11-01T10:00:00Z");
const later = new Date("2026-11-02T10:00:00Z");
const plan = (id: string, price: number, sortOrder?: number, createdAt = day) => ({
  id,
  price,
  createdAt,
  ...(sortOrder === undefined ? {} : { sortOrder }),
});
const ids = (list: { id: string }[]) => list.map((p) => p.id);

check(
  "never-placed plans list cheapest first",
  ids(sortPlans([plan("weekly", 5000), plan("hour", 200), plan("daily", 1000)])),
  ["hour", "daily", "weekly"]
);
check(
  "placed plans come first, in their positions, ahead of cheaper unplaced ones",
  ids(sortPlans([plan("new", 100), plan("b", 900, 1), plan("a", 5000, 0)])),
  ["a", "b", "new"]
);
check(
  "equal price falls back to the older plan first",
  ids(sortPlans([plan("second", 500, undefined, later), plan("first", 500)])),
  ["first", "second"]
);
check(
  "a JSON-round-tripped createdAt sorts the same as a Date",
  ids(sortPlans([plan("second", 500, undefined, later), { ...plan("first", 500), createdAt: day.toISOString() as unknown as Date }])),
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

// --- writing -------------------------------------------------------------

const plans = adminDb.collection("tenants/t1/plans");
const scope = plans.where("locationId", "==", "main");
await Promise.all([
  plans.doc("hour").set({ locationId: "main", price: 200 }),
  plans.doc("daily").set({ locationId: "main", price: 1000 }),
  plans.doc("weekly").set({ locationId: "main", price: 5000 }),
  plans.doc("annex").set({ locationId: "annex", price: 300 }),
]);

check("a never-ordered location has no next position", await nextDisplayPosition(scope), null);

await writeDisplayOrder(scope, ["weekly", "hour", "daily"]);
const positions = async () =>
  Object.fromEntries((await plans.get()).docs.map((d) => [d.id, d.get("sortOrder") ?? null]));
check("the order is written as 0..n-1", await positions(), {
  annex: null,
  daily: 2,
  hour: 1,
  weekly: 0,
});
check("another location's plans are untouched", (await plans.doc("annex").get()).get("sortOrder"), undefined);
check("once ordered, the next position is last", await nextDisplayPosition(scope), 3);

const before = (await plans.doc("weekly").get()).updateTime;
await writeDisplayOrder(scope, ["weekly", "daily", "hour"]);
check(
  "a plan whose position did not change is not rewritten",
  (await plans.doc("weekly").get()).updateTime?.isEqual(before!) ?? false,
  true
);

await rejectsStale("an order missing a plan is refused", () =>
  writeDisplayOrder(scope, ["weekly", "daily"])
);
await rejectsStale("an order naming another location's plan is refused", () =>
  writeDisplayOrder(scope, ["weekly", "daily", "annex"])
);
await rejectsStale("an order naming a plan twice is refused", () =>
  writeDisplayOrder(scope, ["weekly", "daily", "daily"])
);
await plans.doc("monthly").set({ locationId: "main", price: 15000 });
await rejectsStale("an order from before a plan was added is refused", () =>
  writeDisplayOrder(scope, ["weekly", "daily", "hour"])
);
check(
  "a refused order writes nothing",
  await positions(),
  { annex: null, daily: 1, hour: 2, monthly: null, weekly: 0 }
);

if (failed > 0) {
  console.error(`\n${failed} of ${total} failed.`);
  process.exit(1);
}
console.log(`\nAll ${total} cases passed.`);
process.exit(0);
