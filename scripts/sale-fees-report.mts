/**
 * What Monnify actually charged on voucher sales, by sale amount, for setting and checking
 * the payment fee rate (`PlatformConfig.processingFeePassthrough`) from real fees rather
 * than a guess. Read-only.
 *
 *   npm run sale-fees:report -- --target production
 *
 * One row per sale amount: how many sales, the fee range, and the fee as a percentage.
 * Then how far the current rate's formula is from the real fees, in total and per sale.
 * Prints amounts only: no buyer, tenant or reference.
 */
import { loadScriptEnv } from "./load-env.mjs";
import { pointAtTarget, targetFromArgs } from "./db-target.mjs";

loadScriptEnv();
pointAtTarget(targetFromArgs());

const { and, eq, isNotNull } = await import("drizzle-orm");
const { db } = await import("../lib/db");
const { payments } = await import("../lib/db-schema");
const { getPlatformConfig } = await import("../lib/platform-config");
const { describeFeeRate, paymentFeeForPrice } = await import("../lib/processing-fees");
const { feeRateDrift, FEE_RATE_TOLERANCE_PERCENT } = await import("../lib/sale-fees");

const rows = await db()
  .select({ amount: payments.amount, fee: payments.providerFeeKobo })
  .from(payments)
  .where(and(eq(payments.status, "success"), isNotNull(payments.providerFeeKobo)));

if (rows.length === 0) {
  console.log("No sales with a recorded fee yet.");
  process.exit(0);
}

const naira = (kobo: number) => `N${(kobo / 100).toFixed(2)}`;
const byAmount = new Map<number, number[]>();
for (const r of rows) {
  const list = byAmount.get(Number(r.amount)) ?? [];
  list.push(Number(r.fee));
  byAmount.set(Number(r.amount), list);
}

console.log(`${rows.length} sales with Monnify's fee recorded\n`);
console.log("amount        sales   fee (min-max)          fee %");
for (const [amount, fees] of [...byAmount.entries()].sort((a, b) => a[0] - b[0])) {
  const min = Math.min(...fees);
  const max = Math.max(...fees);
  const pct = (fees.reduce((s, f) => s + f, 0) / fees.length / amount) * 100;
  console.log(
    `${naira(amount).padEnd(13)} ${String(fees.length).padEnd(7)} ${`${naira(min)}-${naira(max)}`.padEnd(22)} ${pct.toFixed(2)}%`
  );
}

const config = (await getPlatformConfig()).processingFeePassthrough;
const sales = rows.map((r) => ({ amount: Number(r.amount), providerFeeKobo: Number(r.fee) }));
// The same comparison the platform digest alerts on (lib/sale-fees.ts), over every sale.
const drift = feeRateDrift(sales, config)!;
const exact = sales.filter((s) => paymentFeeForPrice(s.amount, config) === s.providerFeeKobo).length;
console.log(`\nCurrent rate: ${describeFeeRate(config)}`);
console.log(
  `Monnify charged ${naira(drift.actualKobo)}; the rate gives ${naira(drift.rateKobo)} ` +
    `(${drift.driftPercent >= 0 ? "+" : ""}${drift.driftPercent.toFixed(1)}%; the digest flags beyond ${FEE_RATE_TOLERANCE_PERCENT}%)`
);
console.log(`Exactly right on ${exact} of ${sales.length} sales`);
process.exit(0);
