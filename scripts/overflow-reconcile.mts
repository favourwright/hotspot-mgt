/**
 * Checks overflow billing's three records agree, for one Lagos month
 * (docs/billing-and-payments.md, "Overflow billing"): every payment charged at the
 * overflow rate has its revenue ledger entry, of kind "overflow", for the
 * platform's share; and the month's tally (`overflowMonths`) counts the same
 * number of sales. Read-only. Exits 1 if anything disagrees, so it can run
 * daily and alert.
 *
 * Run: npm run overflow:reconcile -- --target production            (this month)
 *      npm run overflow:reconcile -- --target production 2026-11    (a given month)
 *
 * The target is required (scripts/db-target.mts says why).
 */
import { loadScriptEnv } from "./load-env.mjs";
import { describeUrl, pointAtTarget, targetFromArgs } from "./db-target.mjs";

loadScriptEnv();
const url = pointAtTarget(targetFromArgs());

const { and, eq, gte, inArray } = await import("drizzle-orm");
const { db } = await import("../lib/db");
const { payments, platformRevenue, tenants } = await import("../lib/db-schema");
const { readOverflowMonth, shadowMonth } = await import("../lib/customer-seats");
const { parseOverflowTerms } = await import("../lib/overflow");
const { revenueEntryId } = await import("../lib/platform-revenue");

console.log(`Reading ${describeUrl(url)}`);
const month = process.argv.find((a) => /^\d{4}-\d{2}$/.test(a)) ?? shadowMonth(new Date());
const [y, m] = month.split("-").map(Number);
// Lagos is UTC+1 all year.
const start = new Date(Date.UTC(y, m - 1, 1, -1));
const end = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1, -1));

let problems = 0;
let tenantsChecked = 0;
let salesChecked = 0;

const rows = await db().select({ id: tenants.id, overflow: tenants.overflow }).from(tenants);
for (const tenant of rows) {
  if (!parseOverflowTerms(tenant.overflow)) continue;
  tenantsChecked += 1;
  // From a day before the month, because a sale counts in the month its
  // fulfilment began (`overflowMonth`, copied onto the payment), and its
  // payment can be written just after midnight.
  const sales = await db()
    .select()
    .from(payments)
    .where(
      and(
        eq(payments.tenantId, tenant.id),
        eq(payments.commissionBasis, "overflow"),
        gte(payments.createdAt, new Date(start.getTime() - 24 * 60 * 60 * 1000))
      )
    );
  const inMonth = sales.filter((p) =>
    p.overflowMonth !== null
      ? p.overflowMonth === month
      : p.createdAt.getTime() >= start.getTime() && p.createdAt.getTime() < end.getTime()
  );
  const entries = inMonth.length
    ? await db()
        .select()
        .from(platformRevenue)
        .where(inArray(platformRevenue.id, inMonth.map((p) => revenueEntryId("sale", p.reference))))
    : [];
  const entryById = new Map(entries.map((e) => [e.id, e]));
  for (const p of inMonth) {
    salesChecked += 1;
    const entry = entryById.get(revenueEntryId("sale", p.reference));
    if (!entry) {
      problems += 1;
      console.log(`MISSING ENTRY  ${tenant.id} ${p.reference}`);
    } else if (entry.kind !== "overflow" || entry.amountKobo !== p.platformShareKobo) {
      problems += 1;
      console.log(`MISMATCH       ${tenant.id} ${p.reference}: entry ${entry.kind} ${entry.amountKobo}, payment ${p.platformShareKobo}`);
    }
  }
  const tally = (await readOverflowMonth(tenant.id, month))?.overflowSales ?? 0;
  if (tally !== inMonth.length) {
    problems += 1;
    console.log(`TALLY          ${tenant.id}: month says ${tally}, payments say ${inMonth.length}`);
  }
}

console.log(`\n${month}: ${tenantsChecked} businesses with terms, ${salesChecked} overflow sales checked, ${problems} problems.`);
process.exit(problems > 0 ? 1 : 0);
