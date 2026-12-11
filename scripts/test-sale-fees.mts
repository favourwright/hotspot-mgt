/**
 * The provider's fee on voucher sales (lib/sale-fees.ts) against a real database: which
 * sales are asked about, what is written, that nothing is overwritten, and that the
 * transactions page's earnings total takes the fee off. Knomad Pay is a stand-in.
 * Runs on PGlite (scripts/test-db.mts).
 *   npm run test:sale-fees
 */
import { startTestDb } from "./test-db.mjs";

delete process.env.KNOMAD_PAY_URL;
delete process.env.KNOMAD_PAY_API_KEY;
await startTestDb();

const { eq } = await import("drizzle-orm");
const { db } = await import("../lib/db");
const { payments, tenants } = await import("../lib/db-schema");
const { setKnomadPayClient } = await import("../lib/knomad-pay");
const { feeRateDrift, recentFeeRateDrift, recordSaleFees } = await import("../lib/sale-fees");
const { getTransactionTotals } = await import("../lib/transactions");
type KnomadPayClient = Parameters<typeof setKnomadPayClient>[0];

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed++;
  else {
    failed++;
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const at = (offset: number) => new Date(Date.now() + offset);

await db().insert(tenants).values({
  id: "t1", slug: "t1", businessName: "T One", ownerUid: "o", ownerEmail: "owner@example.com",
  planId: "", planName: "Free", status: "active", platformFeePercent: 10, monthlyFee: 0,
  createdAt: at(-90 * DAY), nextBillingDate: null,
});

function sale(id: string, values: Partial<typeof payments.$inferInsert>) {
  return {
    id, tenantId: "t1", userId: "u1", userEmail: "buyer@example.com", planId: "p1", planName: "Day",
    locationId: "l1", amount: 10_000, reference: id, status: "success", payeeReference: "tenant_t1",
    platformShareKobo: 1_000, tenantShareKobo: 9_000, createdAt: at(-DAY), ...values,
  } as typeof payments.$inferInsert;
}
await db().insert(payments).values([
  sale("tenant-bears", {}),
  sale("platform-bears", {}),
  sale("not-reported", {}),
  sale("before-knomad-pay", {}),
  sale("unsplit", { payeeReference: null, tenantShareKobo: 0, platformShareKobo: 10_000 }),
  sale("too-new", { createdAt: at(-MIN) }),
  sale("failed", { status: "failed" }),
  sale("known", { providerFeeKobo: 140, tenantFeeKobo: 0 }),
]);

// What Knomad Pay answers for each charge.
const fees: Record<string, { feeKobo: number | null; bearsFee: boolean; payeeFee: number | null } | "missing" | "limited"> = {
  "tenant-bears": { feeKobo: 140, bearsFee: true, payeeFee: 140 },
  "platform-bears": { feeKobo: 140, bearsFee: false, payeeFee: 0 },
  "not-reported": { feeKobo: null, bearsFee: true, payeeFee: null },
  "before-knomad-pay": "missing",
};
const asked: string[] = [];
setKnomadPayClient({
  async getCharge(reference: string) {
    asked.push(reference);
    const f = fees[reference];
    if (!f || f === "missing") return { ok: false, code: "NOT_FOUND", message: "No such charge", status: 404 };
    if (f === "limited") return { ok: false, code: "RATE_LIMITED", message: "Too many requests", status: 429 };
    return {
      ok: true,
      data: {
        reference, status: "succeeded", feeKobo: f.feeKobo,
        split: { payees: [{ payee: "tenant_t1", amountKobo: 9_000, bearsFee: f.bearsFee, feeKobo: f.payeeFee }], platformKobo: 1_000 },
      },
    };
  },
} as unknown as KnomadPayClient);

const row = async (id: string) => (await db().select().from(payments).where(eq(payments.id, id)))[0]!;
const since = at(-7 * DAY);

// A dry run writes nothing.
const dry = await recordSaleFees({ since });
check("a dry run asks only split, successful, settled sales still missing a fee",
  JSON.stringify(asked.sort()) === JSON.stringify(["before-knomad-pay", "not-reported", "platform-bears", "tenant-bears"]), asked.join(","));
check("a dry run counts what it would record", dry.recorded === 2 && dry.waiting === 1 && dry.notAtGateway === 1 && dry.errors.length === 0, JSON.stringify(dry));
check("a dry run writes nothing", (await row("tenant-bears")).providerFeeKobo === null);

const run = await recordSaleFees({ since, apply: true });
check("applied: the same counts", run.recorded === 2 && run.waiting === 1 && run.errors.length === 0, JSON.stringify(run));
const tb = await row("tenant-bears");
check("tenant bears it: the fee and their part", tb.providerFeeKobo === 140 && tb.tenantFeeKobo === 140, JSON.stringify(tb));
const pb = await row("platform-bears");
check("platform bears it: the fee, none of it the tenant's", pb.providerFeeKobo === 140 && pb.tenantFeeKobo === 0, JSON.stringify(pb));
const nr = await row("not-reported");
check("not reported yet: still unknown", nr.providerFeeKobo === null && nr.tenantFeeKobo === null);
check("a sale Knomad Pay does not know is left alone, without an error", (await row("before-knomad-pay")).providerFeeKobo === null);

// Monnify reports it later; nothing written is ever replaced.
fees["not-reported"] = { feeKobo: 75, bearsFee: true, payeeFee: 75 };
fees["tenant-bears"] = { feeKobo: 999, bearsFee: true, payeeFee: 999 };
asked.length = 0;
await recordSaleFees({ since, apply: true });
check("a fee reported later is picked up", (await row("not-reported")).tenantFeeKobo === 75);
check("a recorded sale is not asked again", !asked.includes("tenant-bears") && !asked.includes("known"), asked.join(","));
check("a recorded fee is never replaced", (await row("tenant-bears")).providerFeeKobo === 140);

// Rate limited: the run stops at once, so it does not keep pressing on the budget live
// checkout shares, and says so. Sales are asked oldest first.
await db().insert(payments).values([sale("limited-1", { createdAt: at(-3 * DAY) }), sale("limited-2", { createdAt: at(-2 * DAY) })]);
fees["limited-1"] = "limited";
fees["limited-2"] = { feeKobo: 50, bearsFee: false, payeeFee: 0 };
asked.length = 0;
const limited = await recordSaleFees({ since, apply: true, paceMs: 1 });
check("rate limited: stops at the first refusal", limited.rateLimited && asked.length === 1 && asked[0] === "limited-1", asked.join(","));
check("rate limited: reported as an error", limited.errors.some((e) => e.includes("rate limit")), JSON.stringify(limited.errors));
check("rate limited: nothing after it written", (await row("limited-2")).providerFeeKobo === null);
fees["limited-1"] = { feeKobo: 50, bearsFee: false, payeeFee: 0 };
await recordSaleFees({ since, apply: true, paceMs: 1 });
check("the next run carries on", (await row("limited-1")).providerFeeKobo === 50 && (await row("limited-2")).providerFeeKobo === 50);

// The transactions page: collected is what buyers paid; earnings is what reached the tenant.
const totals = await getTransactionTotals({ tenantId: "t1", filters: { status: null, locationId: null, from: null, to: null } });
// Eight successful split sales at a 9,000 share, less the tenant's fees (140 and 75), and
// the unsplit one at its whole 10,000.
const want = 8 * 9_000 - 140 - 75 + 10_000;
check("earnings: shares less the tenant's fees, unsplit sales whole", totals.earnedKobo === want, `${totals.earnedKobo} != ${want}`);
check("collected is still what buyers paid", totals.collectedKobo === 9 * 10_000, String(totals.collectedKobo));
check("fees pending: only the ones not known yet", totals.feesPending === 2, String(totals.feesPending));

// The rate against Monnify's real fees: what the platform digest alerts on.
const RATE = { enabled: false, percent: 1.5, flatFeeKobo: 0, capKobo: 200_000, waiveFlatFeeBelowKobo: 0 };
check("no sales, no drift", feeRateDrift([], RATE) === null);
const even = feeRateDrift([{ amount: 10_000, providerFeeKobo: 150 }], RATE)!;
check("the rate matches Monnify: no drift", even.driftPercent === 0 && even.rateKobo === 150, JSON.stringify(even));
const over = feeRateDrift([{ amount: 10_000, providerFeeKobo: 100 }], RATE)!;
check("the rate above Monnify: positive drift", Math.round(over.driftPercent) === 50, JSON.stringify(over));
const under = feeRateDrift([{ amount: 10_000, providerFeeKobo: 300 }], RATE)!;
check("the rate below Monnify: negative drift", Math.round(under.driftPercent) === -50, JSON.stringify(under));
// Monnify's real pricing, fitted from 204 production sales on 2026-12-06: 1.5% plus 7.5%
// VAT, no flat fee, no cap seen. The rate must give its exact figure on every amount.
{
  const MONNIFY = { enabled: false, percent: 1.6125, flatFeeKobo: 0, capKobo: 0, waiveFlatFeeBelowKobo: 0 };
  const seen: [number, number][] = [[10_000, 161], [50_000, 806], [80_000, 1_290], [185_000, 2_983], [200_000, 3_225], [400_000, 6_450], [700_000, 11_288]];
  const fit = feeRateDrift(seen.map(([amount, providerFeeKobo]) => ({ amount, providerFeeKobo })), MONNIFY)!;
  check("Monnify's 1.6125%: the rate's figure on every amount seen", fit.driftPercent === 0, JSON.stringify(fit));
}
const recent = await recentFeeRateDrift(RATE);
check("recent drift reads only sales with a recorded fee", recent !== null && recent.sales === 6, JSON.stringify(recent));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
