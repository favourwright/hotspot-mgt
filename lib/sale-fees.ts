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
import { paymentFeeForPrice, type ProcessingFeeConfig } from "@/lib/processing-fees";

/** A sale's fee is not asked for before this: Knomad Pay itself waits ~10 minutes. */
export const SALE_FEE_DELAY_MS = 15 * 60 * 1000;
/** How far back the cron looks. Knomad Pay alerts on a fee still missing after 2 days. */
export const SALE_FEE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/*
 * Pacing. Knomad Pay allows 300 requests a minute per key, and this app's key is the one
 * live checkout uses: a burst here refuses real buyers. The first backfill, unpaced, was
 * refused (RATE_LIMITED) after a few hundred requests in seconds (2026-12-04). So
 * requests are spaced, a run is capped, and the first RATE_LIMITED ends the run.
 */
/** The cron's share: 30 sales, 250 ms apart, about 8 seconds of its tick. */
export const SALE_FEE_CRON_LIMIT = 30;
export const SALE_FEE_CRON_PACE_MS = 250;
/** The backfill's: about 120 a minute, under half the key's budget. */
export const SALE_FEE_BACKFILL_PACE_MS = 500;

export interface SaleFeeRun {
  /** Sales asked about. */
  checked: number;
  /** Sales given a fee (or, in a dry run, that would be). */
  recorded: number;
  /** Sales whose fee Monnify has not reported yet. */
  waiting: number;
  /** Sales Knomad Pay does not know: from before it, never to have a fee here. */
  notAtGateway: number;
  /** True when Knomad Pay refused for the rate limit and the run stopped early. */
  rateLimited: boolean;
  errors: string[];
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
  /** Milliseconds between requests to Knomad Pay. */
  paceMs?: number;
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
    .limit(options.limit ?? SALE_FEE_CRON_LIMIT);

  const run: SaleFeeRun = { checked: 0, recorded: 0, waiting: 0, notAtGateway: 0, rateLimited: false, errors: [] };
  for (const [i, row] of rows.entries()) {
    if (i > 0 && options.paceMs) await pause(options.paceMs);
    let fees: ReturnType<typeof chargeFees>;
    try {
      const result = await knomadPay().getCharge(row.reference);
      if (!result.ok) {
        if (result.code === "RATE_LIMITED") {
          // Stop rather than keep pressing on the budget live checkout shares; the rest
          // are picked up next run.
          run.rateLimited = true;
          run.errors.push(`sale fees: Knomad Pay rate limit reached after ${run.checked} sales; stopped`);
          break;
        }
        run.checked += 1;
        // A sale Knomad Pay does not know (from before it) never will have a fee here.
        if (result.code === "NOT_FOUND") run.notAtGateway += 1;
        else run.errors.push(`sale fee ${row.reference}: ${result.code}`);
        continue;
      }
      run.checked += 1;
      fees = chargeFees(result.data);
    } catch (error) {
      run.checked += 1;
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

/** The window, the minimum sample and the gap past which the rate is reported as off. */
export const FEE_RATE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const FEE_RATE_MIN_SALES = 20;
export const FEE_RATE_TOLERANCE_PERCENT = 10;

export interface FeeRateDrift {
  sales: number;
  /** What Monnify charged on them. */
  actualKobo: number;
  /** What the payment fee rate gives on the same sales. */
  rateKobo: number;
  /** (rate - actual) / actual: positive charges bearing tenants more than Monnify costs. */
  driftPercent: number;
}

/**
 * How far the payment fee rate (`paymentFeeForPrice`) is from what Monnify actually
 * charged on the same sales. Tenants who bear the fee are charged the rate, so a rate
 * that has drifted from Monnify's pricing over- or under-charges them, silently; the
 * platform digest says so (`platformAttention`, lib/cron-jobs.ts). Null with no sales.
 */
export function feeRateDrift(
  sales: { amount: number; providerFeeKobo: number }[],
  config: ProcessingFeeConfig
): FeeRateDrift | null {
  if (sales.length === 0) return null;
  let actualKobo = 0;
  let rateKobo = 0;
  for (const s of sales) {
    actualKobo += s.providerFeeKobo;
    rateKobo += paymentFeeForPrice(s.amount, config);
  }
  const driftPercent = actualKobo === 0 ? (rateKobo === 0 ? 0 : 100) : ((rateKobo - actualKobo) / actualKobo) * 100;
  return { sales: sales.length, actualKobo, rateKobo, driftPercent };
}

/** `feeRateDrift` over the last 30 days of sales with Monnify's fee recorded. */
export async function recentFeeRateDrift(config: ProcessingFeeConfig, now = Date.now()): Promise<FeeRateDrift | null> {
  const rows = await db()
    .select({ amount: payments.amount, providerFeeKobo: payments.providerFeeKobo })
    .from(payments)
    .where(
      and(
        eq(payments.status, "success"),
        isNotNull(payments.providerFeeKobo),
        gte(payments.createdAt, new Date(now - FEE_RATE_WINDOW_MS))
      )
    );
  return feeRateDrift(
    rows.map((r) => ({ amount: Number(r.amount), providerFeeKobo: Number(r.providerFeeKobo) })),
    config
  );
}
