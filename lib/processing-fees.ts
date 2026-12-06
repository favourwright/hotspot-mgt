/**
 * The payment provider's processing fee, and how a voucher sale divides.
 *
 * Two platform settings decide them (`/superadmin/config`, and per plan for the bearer):
 *
 *  - `processingFeePassthrough`: whether the buyer pays an estimate of the provider's
 *    fee on top of the price, and the formula for it. Off, the price is what is charged.
 *  - `feeBearer`: who pays the payment fee on a sale, the platform or the tenant. A plan
 *    can override the platform's. Monnify's real fee is always taken from the platform's
 *    side; a tenant who bears the fee is charged the rate's fee instead, fixed at checkout
 *    (`tenantPaymentFee`), so what they are told is exactly what their split withheld.
 *
 * Kept pure so `npm run test:processing-fees` can walk it.
 */
import type { BillingPlan, PlatformConfig } from "@/types/schemas";
import { formatNaira } from "@/lib/utils";

export type ProcessingFeeConfig = PlatformConfig["processingFeePassthrough"];
export type FeeBearer = "platform" | "tenant";

/** The estimated fee passed on to the buyer for a price, or 0 when passthrough is off. */
export function estimateProcessingFee(amountKobo: number, config: ProcessingFeeConfig): number {
  if (!config.enabled) return 0;
  return paymentFeeForPrice(amountKobo, config);
}

/**
 * The payment fee rate applied to a price, whether or not it is passed on to the buyer:
 * the one formula, for the buyer's surcharge and for a tenant who bears the fee.
 */
export function paymentFeeForPrice(amountKobo: number, config: ProcessingFeeConfig): number {
  if (amountKobo <= 0) return 0;
  // Rounded to 6 places first, so a half kobo at a rate like 1.6125% (Monnify's 1.5% plus
  // VAT) rounds up as Monnify's does, never down for a float landing at .4999.
  let fee = Math.round(Number(((amountKobo * config.percent) / 100).toFixed(6)));
  if (amountKobo > config.waiveFlatFeeBelowKobo) fee += config.flatFeeKobo;
  if (config.capKobo > 0) fee = Math.min(fee, config.capKobo);
  return fee;
}

/**
 * The payment fee a tenant who bears it is charged on a sale, fixed at checkout: the rate
 * applied to the price. Nothing when the platform bears it, and nothing when the buyer
 * already paid it on top (passthrough), which would charge the same fee twice.
 */
export function tenantPaymentFee(input: {
  bearer: FeeBearer;
  priceKobo: number;
  /** The fee passed on to the buyer, already in the amount charged. */
  passedOnFeeKobo: number;
  config: ProcessingFeeConfig;
}): number {
  if (input.bearer !== "tenant" || input.passedOnFeeKobo > 0) return 0;
  return paymentFeeForPrice(input.priceKobo, input.config);
}

/**
 * How a voucher sale divides, as Knomad Pay is told to split it: the tenant's share as a
 * flat amount, so it is exact whatever Monnify's fee turns out to be.
 *
 * The platform keeps its commission on the price, the fee passed on to the buyer, and the
 * fee a tenant who bears it is charged (`tenantFeeKobo`); the tenant gets the rest.
 * Monnify takes its real fee from the platform's side, so the tenant's share is final.
 *
 * `tenantFeeKobo` null is a checkout from before that (pending purchases made before
 * 2026-12-06): then a tenant who bore the fee had Monnify take it from their share, and
 * kept the passed-on fee to cover it. Kept so a sale in flight across the change is
 * checked by the rule it was split by.
 */
export function saleShares(input: {
  amountKobo: number;
  priceKobo: number;
  feeKobo: number;
  platformFeePercent: number;
  bearer: FeeBearer;
  tenantFeeKobo: number | null;
}): { platformShareKobo: number; tenantShareKobo: number } {
  const commission = Math.round((input.priceKobo * input.platformFeePercent) / 100);
  const platformShareKobo =
    input.tenantFeeKobo === null
      ? commission + (input.bearer === "platform" ? input.feeKobo : 0)
      : commission + input.feeKobo + input.tenantFeeKobo;
  return { platformShareKobo, tenantShareKobo: input.amountKobo - platformShareKobo };
}

/** Whole naira without ".00", for a rate read at a glance. */
const naira = (kobo: number) => formatNaira(kobo).replace(/\.00$/, "");

/** The rate in words, for a plan card and the fee report: "1.5% + ₦100 (above ₦2,500), capped at ₦2,000". */
export function describeFeeRate(config: ProcessingFeeConfig): string {
  let text = `${config.percent}%`;
  if (config.flatFeeKobo > 0) {
    text += ` + ${naira(config.flatFeeKobo)}`;
    if (config.waiveFlatFeeBelowKobo > 0) text += ` (above ${naira(config.waiveFlatFeeBelowKobo)})`;
  }
  if (config.capKobo > 0) text += `, capped at ${naira(config.capKobo)}`;
  return text;
}

/**
 * The plan card's line for a plan whose tenants bear the payment fee: the rate they are
 * charged per sale, the same formula `tenantPaymentFee` charges. None when the platform
 * bears it, or when buyers pay it on top (passthrough), since then the tenant pays nothing.
 */
export function paymentFeeCardLine(
  // The whole plan, not its public form: that leaves `feeBearer` out, and reading it as
  // absent would silently show the platform default.
  plan: Pick<BillingPlan, "feeBearer">,
  config: Pick<PlatformConfig, "feeBearer" | "processingFeePassthrough">
): string | null {
  const bearer = plan.feeBearer ?? config.feeBearer;
  if (bearer !== "tenant" || config.processingFeePassthrough.enabled) return null;
  return `Payment fee of ${describeFeeRate(config.processingFeePassthrough)} per sale`;
}
