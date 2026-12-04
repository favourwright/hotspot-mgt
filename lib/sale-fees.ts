/**
 * The provider's fee on each voucher sale, as Monnify charged it.
 *
 * Monnify reports its fee some minutes after a payment, so a sale is usually fulfilled
 * before its fee is known. Knomad Pay asks Monnify for it and puts it on the charge
 * (`feeKobo`, and each payee's part of it), without an event: this reads it back for
 * sales still missing it, from `payment-reconcile` every 15 minutes, and once over
 * history from `npm run sale-fees:backfill`.
 *
 * Never worked out here. The fee depends on how the buyer paid and on Monnify's caps,
 * so an estimate would drift; `estimateProcessingFee` is only the price passed on to a
 * buyer, never what the sale actually cost.
 *
 * What it changes: a tenant's net on a sale is `tenantShareKobo - tenantFeeKobo`. The
 * tenant's part is 0 at once when the platform bears the fee (the default), so only a
 * tenant whose plan makes them bear it waits for the fee (`saleNet`, lib/sale-net.ts).
 */
import { and, asc, eq, gte, isNotNull, isNull, lt, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { payments } from "@/lib/db-schema";
import { chargeFees, knomadPay } from "@/lib/knomad-pay";

/** A sale's fee is not asked for before this: Knomad Pay itself waits ~10 minutes. */
export const SALE_FEE_DELAY_MS = 15 * 60 * 1000;
/** How far back the cron looks. Knomad Pay alerts on a fee still missing after 2 days. */
export const SALE_FEE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface SaleFeeRun {
  /** Sales asked about. */
  checked: number;
  /** Sales given a fee (or, in a dry run, that would be). */
  recorded: number;
  /** Sales whose fee Monnify has not reported yet. */
  waiting: number;
  errors: string[];
}

/**
 * Fills in the fee on successful split sales that lack it, oldest first. Only split sales:
 * one with no payee was not a Knomad Pay split (or predates Knomad Pay), and has no fee to
 * read here. Safe to run twice: a fee is written only where it is still null.
 */
export async function recordSaleFees(options: {
  since: Date;
  until?: Date;
  limit?: number;
  apply?: boolean;
}): Promise<SaleFeeRun> {
  const until = options.until ?? new Date(Date.now() - SALE_FEE_DELAY_MS);
  const rows = await db()
    .select({ id: payments.id, reference: payments.reference })
    .from(payments)
    .where(
      and(
        eq(payments.status, "success"),
        isNotNull(payments.payeeReference),
        or(isNull(payments.providerFeeKobo), isNull(payments.tenantFeeKobo)),
        gte(payments.createdAt, options.since),
        lt(payments.createdAt, until)
      )
    )
    .orderBy(asc(payments.createdAt))
    .limit(options.limit ?? 200);

  const run: SaleFeeRun = { checked: 0, recorded: 0, waiting: 0, errors: [] };
  for (const row of rows) {
    run.checked += 1;
    let fees: ReturnType<typeof chargeFees>;
    try {
      const result = await knomadPay().getCharge(row.reference);
      if (!result.ok) {
        // A sale Knomad Pay does not know (from before it) never will have a fee here.
        if (result.code !== "NOT_FOUND") run.errors.push(`sale fee ${row.reference}: ${result.code}`);
        continue;
      }
      fees = chargeFees(result.data);
    } catch (error) {
      run.errors.push(`sale fee ${row.reference}: ${(error as Error).message}`);
      continue;
    }
    if (fees.providerFeeKobo === null && fees.tenantFeeKobo === null) {
      run.waiting += 1;
      continue;
    }
    if (fees.providerFeeKobo === null) run.waiting += 1;
    else run.recorded += 1;
    if (!options.apply) continue;
    // Each column only where still null: a value once written is never replaced.
    if (fees.providerFeeKobo !== null) {
      await db()
        .update(payments)
        .set({ providerFeeKobo: fees.providerFeeKobo })
        .where(and(eq(payments.id, row.id), isNull(payments.providerFeeKobo)));
    }
    if (fees.tenantFeeKobo !== null) {
      await db()
        .update(payments)
        .set({ tenantFeeKobo: fees.tenantFeeKobo })
        .where(and(eq(payments.id, row.id), isNull(payments.tenantFeeKobo)));
    }
  }
  return run;
}
