/**
 * Voucher sales through Knomad Pay, exercised without the network.
 *
 * Three things decide whether a tenant is paid right: the processing fee passed on, the
 * split sent to Knomad Pay, and how its answer is read back by fulfilment. The split
 * must give the platform its commission (plus the passed-on fee when it bears the fee)
 * and the tenant the rest, for every setting. And the read-back must make fulfilment's
 * expected-share check agree, or every sale raises a split-mismatch warning (as the
 * first comped tenant's once did).
 *
 * Run: npm run test:knomad-pay
 */
import type { Charge } from "@favourwright/knomad-pay-client";
import type { KnomadPayClient } from "@favourwright/knomad-pay-client";
import { chargeFees, knomadPaySplit, setKnomadPayClient, startKnomadPayCharge, toVerifiedCharge } from "../lib/knomad-pay";
import { recordedSaleShares, saleNet } from "../lib/sale-net";
import { describeFeeRate, estimateProcessingFee, paymentFeeCardLine, paymentFeeForPrice, saleShares, tenantPaymentFee } from "../lib/processing-fees";
import { worthAskingAgain } from "../lib/payment-standing";

let failed = 0;
let total = 0;
function check(name: string, ok: boolean, detail = "") {
  total += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ${detail}`}`);
}

const PRICE = 100_000; // 1,000 naira
const PAYEE = "tenant_t1";

// 0. The processing fee passed on: off is nothing; on, the formula with its waiver and cap.
const ON = { enabled: true, percent: 1.5, flatFeeKobo: 10_000, capKobo: 200_000, waiveFlatFeeBelowKobo: 250_000 };
check("passthrough off adds nothing", estimateProcessingFee(PRICE, { ...ON, enabled: false }) === 0);
check("small amount: percentage only", estimateProcessingFee(PRICE, ON) === 1_500);
check("above the waiver: percentage plus the flat fee", estimateProcessingFee(500_000, ON) === 7_500 + 10_000);
check("capped", estimateProcessingFee(50_000_000, ON) === 200_000);
check("nothing on nothing", estimateProcessingFee(0, ON) === 0);

// 1. The tenant's payment fee, fixed at checkout: the rate on the price when they bear it,
// nothing when the platform does, and nothing when the buyer already paid it on top.
const RATE = { ...ON, enabled: false };
const RATE_FEE = paymentFeeForPrice(PRICE, RATE);
check("the rate applies whether or not it is passed on", RATE_FEE === 1_500 && estimateProcessingFee(PRICE, RATE) === 0);
check("tenant bears it: the rate's fee", tenantPaymentFee({ bearer: "tenant", priceKobo: PRICE, passedOnFeeKobo: 0, config: RATE }) === RATE_FEE);
check("platform bears it: nothing", tenantPaymentFee({ bearer: "platform", priceKobo: PRICE, passedOnFeeKobo: 0, config: RATE }) === 0);
check("the buyer paid it on top: not charged twice", tenantPaymentFee({ bearer: "tenant", priceKobo: PRICE, passedOnFeeKobo: 1_500, config: ON }) === 0);

// 1a. The plan card states the rate a bearing tenant is charged, and nothing otherwise.
const cfg = (feeBearer: "platform" | "tenant", enabled: boolean) => ({ feeBearer, processingFeePassthrough: { ...ON, enabled } });
const line = paymentFeeCardLine({ feeBearer: "tenant" }, cfg("platform", false));
check("tenant bears it: the card states the rate", line !== null && line.includes(describeFeeRate(RATE)), String(line));
check("platform bears it: no line", paymentFeeCardLine({ feeBearer: "platform" }, cfg("tenant", false)) === null);
check("a plan with no bearer of its own takes the platform's", paymentFeeCardLine({ feeBearer: null }, cfg("tenant", false)) !== null);
check("the buyer pays it on top: the tenant pays nothing, no line", paymentFeeCardLine({ feeBearer: "tenant" }, cfg("platform", true)) === null);

// 1b. The split: the platform keeps its commission, the passed-on fee and the tenant's fee;
// Monnify's real fee is always the platform's, so the tenant's share is final.
for (const feeKobo of [0, 1_500]) {
  for (const bearer of ["platform", "tenant"] as const) {
    for (const platformFeePercent of [0, 10, 33]) {
      const amount = PRICE + feeKobo;
      const commission = Math.round((PRICE * platformFeePercent) / 100);
      const tenantFeeKobo = tenantPaymentFee({ bearer, priceKobo: PRICE, passedOnFeeKobo: feeKobo, config: RATE });
      const wantPlatform = commission + feeKobo + tenantFeeKobo;
      const ours = knomadPaySplit({ amountKobo: amount, priceKobo: PRICE, feeKobo, platformFeePercent, bearer, tenantFeeKobo, payeeReference: PAYEE });
      const label = `fee ${feeKobo}, ${bearer} bears, ${platformFeePercent}%`;
      check(`platform share is commission + passed-on fee + tenant's fee (${label})`, ours?.platformShareKobo === wantPlatform, `got ${ours?.platformShareKobo}, want ${wantPlatform}`);
      check(`tenant + platform = what the buyer pays (${label})`, ours !== null && ours.tenantShareKobo + ours.platformShareKobo === amount);
      const payee = ours?.split.payees[0];
      check(
        `flat tenant share, Monnify's fee always the platform's (${label})`,
        payee !== undefined && "amountKobo" in payee.share && payee.share.amountKobo === ours!.tenantShareKobo && ours!.split.feeBearer === "platform",
      );
    }
  }
}
check("tenant bears it, nothing passed on: keeps price less commission and the rate's fee",
  knomadPaySplit({ amountKobo: PRICE, priceKobo: PRICE, feeKobo: 0, platformFeePercent: 10, bearer: "tenant", tenantFeeKobo: RATE_FEE, payeeReference: PAYEE })?.tenantShareKobo === PRICE - 10_000 - RATE_FEE);
check("tenant bears it, buyer paid it on top: keeps price less commission",
  knomadPaySplit({ amountKobo: PRICE + 1_500, priceKobo: PRICE, feeKobo: 1_500, platformFeePercent: 10, bearer: "tenant", tenantFeeKobo: 0, payeeReference: PAYEE })?.tenantShareKobo === PRICE - 10_000);

// 1b'. What is recorded and shown matches what was paid. The invariant that broke on
// 2026-12-06 (starlinkkonnect): the tenant's earnings shown must equal the amount the
// split sent them, and the platform share shown must be its commission, never the fee.
for (const feeKobo of [0, 1_500]) {
  for (const bearer of ["platform", "tenant"] as const) {
    for (const platformFeePercent of [0, 10]) {
      const amount = PRICE + feeKobo;
      const tenantFeeKobo = tenantPaymentFee({ bearer, priceKobo: PRICE, passedOnFeeKobo: feeKobo, config: RATE });
      const sent = knomadPaySplit({ amountKobo: amount, priceKobo: PRICE, feeKobo, platformFeePercent, bearer, tenantFeeKobo, payeeReference: PAYEE })!;
      const recorded = recordedSaleShares({ tenantShareKobo: sent.tenantShareKobo, platformShareKobo: sent.platformShareKobo, tenantFeeKobo: 0 }, tenantFeeKobo);
      const shown = saleNet({ amount, payeeReference: PAYEE, ...recorded });
      const label = `fee ${feeKobo}, ${bearer} bears, ${platformFeePercent}%`;
      check(`earnings shown = what the split paid (${label})`, shown.netKobo === sent.tenantShareKobo, `shown ${shown.netKobo}, paid ${sent.tenantShareKobo}`);
      check(`platform share shown = commission + passed-on fee, no tenant fee (${label})`,
        recorded.platformShareKobo === Math.round((PRICE * platformFeePercent) / 100) + feeKobo, String(recorded.platformShareKobo));
      check(`the fee shown is the one withheld (${label})`, recorded.tenantFeeKobo === tenantFeeKobo);
    }
  }
}
check("starlinkkonnect's sale: N500, 0%, tenant bears N8.06: earnings N491.94, platform N0",
  JSON.stringify(recordedSaleShares({ tenantShareKobo: 49_194, platformShareKobo: 806, tenantFeeKobo: 0 }, 806)) ===
    JSON.stringify({ tenantShareKobo: 50_000, platformShareKobo: 0, tenantFeeKobo: 806 }) &&
    saleNet({ amount: 50_000, payeeReference: PAYEE, tenantShareKobo: 50_000, tenantFeeKobo: 806 }).netKobo === 49_194);
check("old rule: recorded as Knomad Pay reports it", JSON.stringify(recordedSaleShares({ tenantShareKobo: 50_000, platformShareKobo: 0, tenantFeeKobo: 806 }, null)) ===
  JSON.stringify({ tenantShareKobo: 50_000, platformShareKobo: 0, tenantFeeKobo: 806 }));
check("no split: nothing recorded", recordedSaleShares(undefined, 806).tenantShareKobo === null);

// 1c. A checkout from before the fixed fee (tenantFeeKobo null) is checked by the rule it
// was split by: Monnify took the fee from a bearing tenant, who kept the passed-on fee.
check("old rule, tenant bears: keeps the passed-on fee",
  saleShares({ amountKobo: PRICE + 1_500, priceKobo: PRICE, feeKobo: 1_500, platformFeePercent: 10, bearer: "tenant", tenantFeeKobo: null }).tenantShareKobo === PRICE + 1_500 - 10_000);
check("old rule, platform bears: the platform keeps it",
  saleShares({ amountKobo: PRICE + 1_500, priceKobo: PRICE, feeKobo: 1_500, platformFeePercent: 10, bearer: "platform", tenantFeeKobo: null }).platformShareKobo === 10_000 + 1_500);

// 2. No split where there is nothing to send a tenant.
check("no payee, no split", knomadPaySplit({ amountKobo: PRICE, priceKobo: PRICE, feeKobo: 0, platformFeePercent: 10, bearer: "platform", tenantFeeKobo: 0, payeeReference: null }) === null);
check("a 100% commission leaves the tenant nothing: no split", knomadPaySplit({ amountKobo: PRICE, priceKobo: PRICE, feeKobo: 0, platformFeePercent: 100, bearer: "platform", tenantFeeKobo: 0, payeeReference: PAYEE }) === null);

// 3. Reading Knomad Pay's answer back.
function charge(overrides: Partial<Charge> = {}): Charge {
  return {
    reference: "hs_1795612538735_0123456789abcdef",
    status: "succeeded",
    statusReason: null,
    amountKobo: PRICE,
    currency: "NGN",
    amountPaidKobo: PRICE,
    checkoutUrl: "https://sdk.monnify.com/checkout/MNFY|1",
    customer: { email: "buyer@example.com", name: null },
    description: "Daily wifi voucher",
    metadata: { planId: "p1", locationId: "l1", tenantId: "t1", userId: "u1", intent: "new" },
    split: { payees: [{ payee: PAYEE, amountKobo: 90_000, bearsFee: false }], platformKobo: 10_000 },
    paidAt: "2026-11-25T12:00:00.000Z",
    paymentMethod: "CARD",
    version: 3,
    createdAt: "2026-11-25T11:59:00.000Z",
    updatedAt: "2026-11-25T12:00:00.000Z",
    ...overrides,
  };
}

const read = toVerifiedCharge(charge());
check("succeeded reads as success", read.success === true && read.data?.status === "success");
check("amount, currency, buyer and metadata carried", read.data?.amount === PRICE && read.data.currency === "NGN" && read.data.customerEmail === "buyer@example.com" && read.data.metadata?.userId === "u1");
check("the split reads as the payee and both shares", read.data?.split?.payeeReference === PAYEE && read.data.split.tenantShareKobo === 90_000 && read.data.split.platformShareKobo === 10_000);
for (const status of ["pending", "initiating", "failed", "expired", "partially_paid", "needs_review"] as const) {
  check(`${status} is not a success`, toVerifiedCharge(charge({ status })).success === false);
}
check("no split, no split figures", toVerifiedCharge(charge({ split: null })).data?.split === undefined);

// 3a. The provider's fee, as Knomad Pay reports it (lib/sale-fees.ts). Never worked out here.
const feesOf = (o: Partial<Charge>) => chargeFees(charge(o));
const tenantBears = (feeKobo: number | null) => ({ payees: [{ payee: PAYEE, amountKobo: 90_000, bearsFee: true, feeKobo }], platformKobo: 10_000 });
check("an event from before the fee: both unknown, the tenant's part 0 when the platform bears it",
  JSON.stringify(feesOf({})) === JSON.stringify({ providerFeeKobo: null, tenantFeeKobo: 0 }));
check("platform bears it: the tenant's part is 0 even before the fee is known",
  JSON.stringify(feesOf({ feeKobo: null })) === JSON.stringify({ providerFeeKobo: null, tenantFeeKobo: 0 }));
check("platform bears it: the fee is carried, none of it the tenant's",
  JSON.stringify(feesOf({ feeKobo: 1_500 })) === JSON.stringify({ providerFeeKobo: 1_500, tenantFeeKobo: 0 }));
check("tenant bears it, not reported yet: both unknown",
  JSON.stringify(feesOf({ feeKobo: null, split: tenantBears(null) })) === JSON.stringify({ providerFeeKobo: null, tenantFeeKobo: null }));
check("tenant bears it: their part as Knomad Pay divided it",
  JSON.stringify(feesOf({ feeKobo: 1_500, split: tenantBears(1_500) })) === JSON.stringify({ providerFeeKobo: 1_500, tenantFeeKobo: 1_500 }));
check("no split: no tenant part", feesOf({ feeKobo: 1_500, split: null }).tenantFeeKobo === null);
check("the read-back carries the fees for fulfilment to record",
  toVerifiedCharge(charge({ feeKobo: 1_500, split: tenantBears(1_500) })).data?.split?.tenantFeeKobo === 1_500);

// 3a'. What a sale left the tenant.
const net = (p: Parameters<typeof saleNet>[0]) => JSON.stringify(saleNet(p));
check("unsplit: the whole amount, as the table has always shown it", net({ amount: 500, payeeReference: null }) === JSON.stringify({ netKobo: 500, feeKobo: null, feePending: false }));
check("split, share unknown: unknown, not zero", net({ amount: 500, payeeReference: PAYEE, tenantShareKobo: null }) === JSON.stringify({ netKobo: null, feeKobo: null, feePending: false }));
check("split, fee still to come: the share, pending", net({ amount: 500, payeeReference: PAYEE, tenantShareKobo: 450, tenantFeeKobo: null }) === JSON.stringify({ netKobo: 450, feeKobo: null, feePending: true }));
check("split, tenant bore the fee: share less it", net({ amount: 500, payeeReference: PAYEE, tenantShareKobo: 450, tenantFeeKobo: 8 }) === JSON.stringify({ netKobo: 442, feeKobo: 8, feePending: false }));
check("split, platform bore the fee: the share untouched", net({ amount: 500, payeeReference: PAYEE, tenantShareKobo: 450, tenantFeeKobo: 0 }) === JSON.stringify({ netKobo: 450, feeKobo: 0, feePending: false }));

// 3b. A charge that is not a success says how it stands, for the payment-return page.
const standingOf = (overrides: Partial<Charge>) => {
  const v = toVerifiedCharge(charge(overrides));
  return v.success ? null : v.standing;
};
const OPEN = "https://checkout.example/open";
for (const status of ["pending", "initiating"] as const) {
  const s = standingOf({ status, checkoutUrl: OPEN });
  check(`${status}: awaiting payment, with its checkout to go back to`, s?.state === "awaiting_payment" && s.checkoutUrl === OPEN);
}
for (const status of ["failed", "expired"] as const) {
  const s = standingOf({ status });
  check(`${status}: not paid, so trying again is a new charge`, s?.state === "not_paid" && s.reason === status);
}
for (const status of ["partially_paid", "needs_review"] as const) {
  check(`${status}: money moved, so never "try again"`, standingOf({ status })?.state === "received");
}
check("only awaiting payment and unknown are asked about again", worthAskingAgain({ state: "awaiting_payment", checkoutUrl: null }) && worthAskingAgain({ state: "unknown" }) && !worthAskingAgain({ state: "received" }) && !worthAskingAgain({ state: "not_paid", reason: "failed" }));

// 4. Fulfilment's expected-share check (`saleShares`) agrees with what Knomad Pay reports.
for (const feeKobo of [0, 1_500]) {
  for (const bearer of ["platform", "tenant"] as const) {
    const amount = PRICE + feeKobo;
    const tenantFeeKobo = tenantPaymentFee({ bearer, priceKobo: PRICE, passedOnFeeKobo: feeKobo, config: RATE });
    const division = knomadPaySplit({ amountKobo: amount, priceKobo: PRICE, feeKobo, platformFeePercent: 10, bearer, tenantFeeKobo, payeeReference: PAYEE })!;
    const reported = toVerifiedCharge(charge({ amountKobo: amount, split: { payees: [{ payee: PAYEE, amountKobo: division.tenantShareKobo, bearsFee: false }], platformKobo: division.platformShareKobo } }));
    const expected = saleShares({ amountKobo: amount, priceKobo: PRICE, feeKobo, platformFeePercent: 10, bearer, tenantFeeKobo }).tenantShareKobo;
    check(`fulfilment expects what Knomad Pay reports (fee ${feeKobo}, ${bearer} bears)`, expected === reported.data!.split!.tenantShareKobo, `expected ${expected}, reported ${reported.data!.split!.tenantShareKobo}`);
  }
}

// 3. A start with no clear answer is sent again as the same request, never a new one.
{
  type Answer = { ok: true; data: Charge } | { ok: false; code: string } | "throw";
  const started = charge({ amountKobo: PRICE });
  const startWith = async (answers: Answer[], clock?: { now: () => number }) => {
    const sent: { reference: string; key: string }[] = [];
    const waits: number[] = [];
    setKnomadPayClient({
      createCharge: async (input: { reference: string }, write: { idempotencyKey: string }) => {
        sent.push({ reference: input.reference, key: write.idempotencyKey });
        const answer = answers.shift() ?? { ok: false, code: "OUTCOME_UNKNOWN" };
        if (answer === "throw") throw new Error("fetch failed");
        return answer.ok ? { ok: true, status: 201, data: answer.data, replayed: false } : { ok: false, status: 503, code: answer.code, message: answer.code };
      },
    } as unknown as KnomadPayClient);
    const result = await startKnomadPayCharge(
      { reference: "hs_r1", amountKobo: PRICE, currency: "NGN", customer: { email: "b@example.com" }, description: "x", callbackUrl: "https://example.com/cb", metadata: {} },
      { wait: async (ms) => void waits.push(ms), ...(clock ? { now: clock.now } : {}) }
    );
    setKnomadPayClient(null);
    return { result, sent, waits };
  };

  const quiet = console.warn;
  console.warn = () => {};
  try {
    const resumed = await startWith([{ ok: false, code: "OUTCOME_UNKNOWN" }, "throw", { ok: true, data: started }]);
    check("an unknown outcome, then no answer, then the charge: started", resumed.result.ok);
    check(
      "every try is the same reference under the same key",
      resumed.sent.length === 3 && resumed.sent.every((s) => s.reference === "hs_r1" && s.key === "charge:hs_r1"),
      JSON.stringify(resumed.sent)
    );
    check("it waits a second, then three, between tries", JSON.stringify(resumed.waits) === "[1000,3000]", JSON.stringify(resumed.waits));

    const outage = await startWith([]);
    check("gives up after three tries when the outcome stays unknown", !outage.result.ok && outage.sent.length === 3 && !outage.result.ok && outage.result.attempts === 3);

    const refused = await startWith([{ ok: false, code: "PROVIDER_REFUSED" }]);
    check("a clear refusal is not sent again", !refused.result.ok && refused.sent.length === 1 && refused.result.code === "PROVIDER_REFUSED");
    check("an outage is reported as unclear, so the buyer can resume it", !outage.result.ok && outage.result.unclear === true);
    check("a refusal is not unclear: that checkout is over", !refused.result.ok && refused.result.unclear === false);

    const invalid = await startWith([{ ok: false, code: "INVALID_SPLIT" }]);
    check("a request the gateway rejects is not sent again", !invalid.result.ok && invalid.sent.length === 1);

    let t = 0;
    const slow = await startWith([], { now: () => (t += 12_000) });
    check("stops when the next try would go past the budget", !slow.result.ok && slow.sent.length < 3, `sent ${slow.sent.length}`);
  } finally {
    console.warn = quiet;
  }
}

// 4. Charge starts that keep getting no answer raise one alert per outage, not one per tap.
{
  const { notePaymentStartFailure, resetPaymentStartAlerts, ALERT_QUIET_MS, ALERT_WINDOW_MS } = await import(
    "../lib/payment-start-alert"
  );
  resetPaymentStartAlerts();
  const T = 1_000_000_000;
  check("one failure is not an outage", !notePaymentStartFailure(T).alert);
  check("two are not either", !notePaymentStartFailure(T + 10_000).alert);
  check("the third within five minutes raises the alert", notePaymentStartFailure(T + 20_000).alert);
  check("the fourth, in the same outage, does not raise it again", !notePaymentStartFailure(T + 30_000).alert);

  resetPaymentStartAlerts();
  notePaymentStartFailure(T);
  notePaymentStartFailure(T + 1_000);
  check("three spread wider than the window are not an outage", !notePaymentStartFailure(T + ALERT_WINDOW_MS + 2_000).alert);

  resetPaymentStartAlerts();
  for (const at of [T, T + 1, T + 2]) notePaymentStartFailure(at);
  const later = T + ALERT_QUIET_MS + 10;
  notePaymentStartFailure(later);
  notePaymentStartFailure(later + 1);
  check("a new outage after the quiet period alerts again", notePaymentStartFailure(later + 2).alert);
  resetPaymentStartAlerts();
}

if (failed > 0) {
  console.error(`\n${failed} of ${total} failed.`);
  process.exit(1);
}
console.log(`\nAll ${total} cases passed.`);
