/**
 * "This voucher is for Graceland": the lookup behind the portal's message
 * for a code typed on the wrong location's wifi (lib/voucher-elsewhere.ts).
 * Runs on PGlite.
 *
 *   npm run test:voucher-elsewhere
 */
import { startTestDb } from "./test-db.mjs";

await startTestDb();

const { db } = await import("../lib/db");
const { generatedCodes, locations, tenants, voucherBatches, vouchers } = await import("../lib/db-schema");
const { voucherLocationElsewhere } = await import("../lib/voucher-elsewhere");

let failed = 0;
function check(label: string, ok: boolean, detail = "") {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `  ${detail}`}`);
}

for (const id of ["t1", "t2"]) {
  await db().insert(tenants).values({
    id, slug: id, businessName: id, ownerUid: `${id}-owner`, ownerEmail: "o@example.com",
    planId: "", planName: "Free", status: "active", platformFeePercent: 0, monthlyFee: 0, nextBillingDate: null,
  } as typeof tenants.$inferInsert);
}
await db().insert(locations).values([
  { id: "wash", tenantId: "t1", name: "WashingtonLodge", routerId: "r1", active: true, publicKey: "washingtonlodge" },
  { id: "grace", tenantId: "t1", name: "Graceland", routerId: "r2", active: true, publicKey: "graceland" },
  { id: "other", tenantId: "t2", name: "Elsewhere Inc", routerId: "r3", active: true, publicKey: "elsewhere" },
]);

let n = 0;
async function voucher(values: Partial<typeof vouchers.$inferInsert>) {
  await db().insert(vouchers).values({
    id: `v${++n}`, tenantId: "t1", userEmail: "b@example.com", planId: "p", planName: "Day",
    locationId: "grace", locationName: "Grace (old name)", username: `u${n}`, password: "pw",
    duration: "1d", status: "active", ...values,
  });
}
await voucher({ username: "GRACE1", password: "secret" });
await voucher({ username: "WASH1", password: "secret", locationId: "wash" });
await voucher({ username: "OLD1", password: "secret", status: "expired" });
await voucher({ username: "T2CODE", password: "secret", tenantId: "t2", locationId: "other" });

await db().insert(voucherBatches).values({
  id: "b1", tenantId: "t1", routerId: "r2", locationId: "grace", locationName: "Graceland", state: "done",
  count: 1, unusedCount: 1, unusedValueKobo: 0, plan: {}, format: {}, reservation: {}, createdBy: {},
  codes: [{ username: "PRINT1", password: "pp", status: "unused" }],
} as typeof voucherBatches.$inferInsert);
await db().insert(generatedCodes).values({ tenantId: "t1", routerId: "r2", username: "PRINT1", batchId: "b1" });

const ask = (username: string, password: string, currentLocationId = "wash", tenantId = "t1") =>
  voucherLocationElsewhere({ tenantId, currentLocationId, username, password });

check("a Graceland voucher on WashingtonLodge names Graceland, by its current name", (await ask("GRACE1", "secret")) === "Graceland");
check("a wrong password reveals nothing", (await ask("GRACE1", "nope")) === null);
check("an unknown code reveals nothing", (await ask("NOPE", "secret")) === null);
check("a voucher for this location is not 'elsewhere'", (await ask("WASH1", "secret")) === null);
check("on its own location, null", (await ask("GRACE1", "secret", "grace")) === null);
check("an expired voucher is not claimed", (await ask("OLD1", "secret")) === null);
check("another tenant's voucher is never named", (await ask("T2CODE", "secret")) === null);
check("an unused printed code names its batch's location", (await ask("PRINT1", "pp")) === "Graceland");
check("a printed code with the wrong password reveals nothing", (await ask("PRINT1", "x")) === null);

if (failed) {
  console.error(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
process.exit(0);
