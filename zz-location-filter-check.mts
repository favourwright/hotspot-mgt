// Scratch, read-only: checks the location filter against real rows. Delete after.
import { targetFromArgs, pointAtTarget } from "./scripts/db-target.mjs";
pointAtTarget(targetFromArgs());
const { db } = await import("./lib/db");
const { payments, vouchers, voucherBatches } = await import("./lib/db-schema");
const { sql, count } = await import("drizzle-orm");
const { queryTransactions, getTransactionTotals } = await import("./lib/transactions");
const { queryVouchers, getVoucherTotals } = await import("./lib/vouchers-list");
const { listBatchDetails } = await import("./lib/voucher-generation");

// A tenant with payments at two or more locations, else the busiest one.
const [pick] = await db()
  .select({ tenantId: payments.tenantId, locs: sql<number>`count(distinct ${payments.locationId})`.mapWith(Number) })
  .from(payments).groupBy(payments.tenantId)
  .orderBy(sql`count(distinct ${payments.locationId}) desc`).limit(1);
if (!pick) { console.log("no payments"); process.exit(0); }
const tenantId = pick.tenantId;
const locs = await db().selectDistinct({ id: payments.locationId }).from(payments).where(sql`${payments.tenantId} = ${tenantId}`);
console.log(`tenant with ${pick.locs} payment locations`);

const none = { status: null, locationId: null, from: null, to: null };
const all = await getTransactionTotals({ tenantId, filters: none });
let sum = 0, ok = true;
for (const { id } of locs) {
  const t = await getTransactionTotals({ tenantId, filters: { ...none, locationId: id } });
  const page = await queryTransactions({ tenantId, filters: { ...none, locationId: id } });
  const foreign = page.payments.filter((p) => p.locationId !== id).length;
  sum += t.count;
  if (foreign) ok = false;
  console.log(`payments: location count ${t.count}, page ${page.payments.length}, rows from elsewhere ${foreign}`);
}
console.log(`payments: per-location sum ${sum} vs all ${all.count} -> ${sum === all.count ? "PASS" : "FAIL"}; no stray rows ${ok ? "PASS" : "FAIL"}`);

const vAll = await getVoucherTotals({ tenantId, filters: none });
const vlocs = await db().selectDistinct({ id: vouchers.locationId }).from(vouchers).where(sql`${vouchers.tenantId} = ${tenantId}`);
let vsum = 0, vok = true;
for (const { id } of vlocs) {
  const t = await getVoucherTotals({ tenantId, filters: { ...none, locationId: id } });
  const page = await queryVouchers({ tenantId, filters: { ...none, locationId: id } });
  if (page.vouchers.some((v) => v.locationId !== id)) vok = false;
  vsum += t.count;
}
console.log(`vouchers: per-location sum ${vsum} vs all ${vAll.count} -> ${vsum === vAll.count ? "PASS" : "FAIL"}; no stray rows ${vok ? "PASS" : "FAIL"}`);

const [bt] = await db().select({ tenantId: voucherBatches.tenantId, n: count() }).from(voucherBatches).groupBy(voucherBatches.tenantId).orderBy(sql`count(*) desc`).limit(1);
if (bt) {
  const allB = await listBatchDetails(bt.tenantId);
  const byLoc = new Set(allB.map((b) => b.locationId));
  let bok = true;
  for (const id of byLoc) {
    const one = await listBatchDetails(bt.tenantId, { locationId: id });
    if (one.some((b) => b.locationId !== id) || one.length < allB.filter((b) => b.locationId === id).length) bok = false;
  }
  console.log(`batches: ${byLoc.size} locations, filtered lists ${bok ? "PASS" : "FAIL"}`);
} else console.log("batches: none to check");

// The other tenant's location id must come back empty.
const foreign = await getTransactionTotals({ tenantId: "no-such-tenant", filters: { ...none, locationId: locs[0].id } });
console.log(`another tenant's location: ${foreign.count === 0 ? "PASS" : "FAIL"}`);
process.exit(0);
