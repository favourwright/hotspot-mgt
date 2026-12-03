/**
 * Records money given back to a tenant, on the platform revenue ledger.
 *
 * The ledger is never edited (docs/platform-revenue.md): a refund is a new
 * entry with a negative amount, for the same tenant and source, pointing at
 * the entry it refunds. This writes that entry and nothing else. Giving the
 * money back (in Knomad Pay or by transfer) and undoing what it bought (taking
 * credits back in the tenant's billing dialog, ending an addon) are separate
 * steps, done where they are normally done.
 *
 * A dry run unless given --apply. It locks the entry, reads its earlier
 * refunds and writes the new one in one transaction, so two runs at once
 * cannot refund the same money twice, and never more than the entry was for.
 *
 *   npm run revenue:refund -- --target production --entry bill_123 --naira 5000 --reason "Charged twice"
 *   npm run revenue:refund -- --target production --entry bill_123 --naira 5000 --reason "Charged twice" --apply
 *
 * `--entry` is a ledger entry id: a billing charge reference, `sale_<payment
 * reference>`, or `credit_<ledger entry>`; `npm run revenue:reconcile` lists
 * them. The target is required (scripts/db-target.mts says why).
 */
import { loadScriptEnv } from "./load-env.mjs";
import { describeUrl, pointAtTarget, targetFromArgs } from "./db-target.mjs";

loadScriptEnv();
const url = pointAtTarget(targetFromArgs());

const { and, eq } = await import("drizzle-orm");
const { db } = await import("../lib/db");
const { platformRevenue } = await import("../lib/db-schema");
const { refundRevenue, revenueEntryId } = await import("../lib/platform-revenue");

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

const apply = process.argv.includes("--apply");
const entryId = arg("entry");
const naira = Number(arg("naira"));
const reason = arg("reason") ?? "";
if (!entryId || !Number.isFinite(naira) || naira <= 0) {
  console.error('Usage: npm run revenue:refund -- --target <staging|production> --entry <id> --naira <amount> --reason "<why>" [--apply]');
  process.exit(1);
}
const amountKobo = Math.round(naira * 100);

console.log(`On ${describeUrl(url)}`);

try {
  const written = await db().transaction(async (tx) => {
    // Locked: a second run waits here, then sees this one's refund.
    const [o] = await tx.select().from(platformRevenue).where(eq(platformRevenue.id, entryId)).for("update");
    if (!o) throw new Error(`No ledger entry ${entryId}.`);
    const earlier = await tx
      .select({ amountKobo: platformRevenue.amountKobo })
      .from(platformRevenue)
      .where(and(eq(platformRevenue.reference, entryId), eq(platformRevenue.kind, "refund")));
    const alreadyRefundedKobo = earlier.reduce((sum, d) => sum - d.amountKobo, 0);

    console.log(`  entry    ${entryId}: ${o.source}/${o.kind}, tenant ${o.tenantId}, ${o.amountKobo} kobo`);
    console.log(`  refunded ${alreadyRefundedKobo} kobo before, in ${earlier.length} refund(s)`);

    const made = refundRevenue({
      originalId: entryId,
      original: { source: o.source as never, tenantId: o.tenantId, amountKobo: o.amountKobo },
      alreadyRefundedKobo,
      amountKobo,
      reason,
      at: new Date(),
    });
    if (!made.ok) throw new Error(made.error);

    const id = revenueEntryId("refund", `${entryId}_${earlier.length + 1}`);
    console.log(`  ${apply ? "writing" : "would write"} ${id}: ${made.entry.amountKobo} kobo, "${made.entry.note}"`);
    if (apply) await tx.insert(platformRevenue).values({ id, ...made.entry });
    return apply;
  });
  if (!written) console.log("\nDry run. Nothing changed. Add --apply to write.");
  else console.log("\nWritten. The billing page shows it within a minute.");
  process.exit(0);
} catch (error) {
  console.error(`\nNothing written: ${(error as Error).message}`);
  process.exit(1);
}
