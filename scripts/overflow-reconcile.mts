/**
 * Checks overflow billing's three records agree, for one Lagos month
 * (docs/billing-and-payments.md, "Overflow billing"): every payment charged at the
 * overflow rate has its revenue ledger entry, of kind "overflow", for the
 * platform's share; and the month's tally (`overflowMonths`) counts the same
 * number of sales. Read-only. Exits 1 if anything disagrees, so it can run
 * daily and alert.
 *
 * Uses .env.production, so this reads the live project.
 *
 * Run: npm run overflow:reconcile            (this month)
 *      npm run overflow:reconcile -- 2026-11 (a given month)
 */
import { loadScriptEnv } from "./load-env.mjs";

loadScriptEnv();

const { adminDb } = await import("../lib/firebase-admin");
const { COLLECTIONS, TENANT_COLLECTIONS } = await import("../lib/firebase-collections");
const { overflowMonthRef, shadowMonth } = await import("../lib/customer-seats");
const { parseOverflowTerms } = await import("../lib/overflow");
const { revenueEntryId } = await import("../lib/platform-revenue");

const month = process.argv.find((a) => /^\d{4}-\d{2}$/.test(a)) ?? shadowMonth(new Date());
const [y, m] = month.split("-").map(Number);
// Lagos is UTC+1 all year.
const start = new Date(Date.UTC(y, m - 1, 1, -1));
const end = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1, -1));

let problems = 0;
let tenantsChecked = 0;
let salesChecked = 0;

const tenants = await adminDb.collection(COLLECTIONS.TENANTS).get();
for (const tenant of tenants.docs) {
  if (!parseOverflowTerms(tenant.data().overflow)) continue;
  tenantsChecked += 1;
  // From a day before the month, because a sale counts in the month its
  // fulfilment began (`overflowMonth`, copied onto the payment), and its
  // payment can be written just after midnight.
  const payments = await adminDb
    .collection(TENANT_COLLECTIONS.payments(tenant.id))
    .where("commissionBasis", "==", "overflow")
    .where("createdAt", ">=", new Date(start.getTime() - 24 * 60 * 60 * 1000))
    .get();
  const inMonth = payments.docs.filter((d) => {
    const data = d.data();
    if (typeof data.overflowMonth === "string") return data.overflowMonth === month;
    const at = data.createdAt?.toDate?.() as Date | undefined;
    return at !== undefined && at.getTime() >= start.getTime() && at.getTime() < end.getTime();
  });
  for (const p of inMonth) {
    salesChecked += 1;
    const data = p.data();
    const entry = (await adminDb.collection(COLLECTIONS.PLATFORM_REVENUE).doc(revenueEntryId("sale", data.reference)).get()).data();
    if (!entry) {
      problems += 1;
      console.log(`MISSING ENTRY  ${tenant.id} ${data.reference}`);
    } else if (entry.kind !== "overflow" || entry.amountKobo !== data.platformShareKobo) {
      problems += 1;
      console.log(`MISMATCH       ${tenant.id} ${data.reference}: entry ${entry.kind} ${entry.amountKobo}, payment ${data.platformShareKobo}`);
    }
  }
  const tally = Number((await overflowMonthRef(tenant.id, month).get()).get("overflowSales") ?? 0);
  if (tally !== inMonth.length) {
    problems += 1;
    console.log(`TALLY          ${tenant.id}: month says ${tally}, payments say ${inMonth.length}`);
  }
}

console.log(`\n${month}: ${tenantsChecked} businesses with terms, ${salesChecked} overflow sales checked, ${problems} problems.`);
process.exit(problems > 0 ? 1 : 0);
