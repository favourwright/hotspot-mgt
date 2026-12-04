/**
 * Fills in the provider's fee on past voucher sales (lib/sale-fees.ts), from what Knomad
 * Pay has recorded from Monnify for each charge. The `payment-reconcile` cron does the
 * same for the last week on every run; this covers everything before it.
 *
 *   npm run sale-fees:backfill -- --target production           # dry run: what it would record
 *   npm run sale-fees:backfill -- --target production --apply   # write it
 *
 * Only split sales: a sale with no payee was never a Knomad Pay split. A sale Knomad Pay
 * does not know (from before it) is skipped. Asks one charge at a time; a succeeded charge
 * is final, so Knomad Pay answers from its own records without asking Monnify. Writes a
 * fee only where it is still null, so running it twice changes nothing.
 *
 * Talks to the named database (scripts/db-target.mts) and the Knomad Pay named by
 * KNOMAD_PAY_URL, like every maintenance script (scripts/load-env.mts).
 */
import { loadScriptEnv } from "./load-env.mjs";
import { pointAtTarget, targetFromArgs } from "./db-target.mjs";

loadScriptEnv();
pointAtTarget(targetFromArgs());

const { recordSaleFees } = await import("../lib/sale-fees");

const apply = process.argv.slice(2).includes("--apply");
console.log(`${apply ? "APPLY" : "DRY RUN"}: ${process.env.KNOMAD_PAY_URL}\n`);

const run = await recordSaleFees({ since: new Date(0), limit: 100_000, apply });
console.log(`checked ${run.checked}, ${apply ? "recorded" : "would record"} ${run.recorded}, still waiting on Monnify ${run.waiting}`);
for (const error of run.errors) console.log(`  ${error}`);
if (!apply) console.log("\nDry run: nothing written. Add --apply to write it.");
process.exit(run.errors.length > 0 ? 1 : 0);
