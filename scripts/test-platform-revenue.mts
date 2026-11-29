/**
 * What each payment puts on the platform revenue ledger.
 *
 * The two mistakes these catch are the ones that would make the billing page
 * quietly wrong: counting the passed-on processing fee as the platform's
 * money, and giving two payments one entry id (or one payment two).
 *
 * Run: npm run test:platform-revenue
 */
import { chargeRevenue, commissionRevenue, creditGrantRevenue, refundRevenue, revenueEntryId } from "../lib/platform-revenue";

let failed = 0;
let total = 0;

function check(name: string, got: unknown, want: unknown) {
  total += 1;
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(60)} ${JSON.stringify(got)}`);
  if (!ok) console.log(`      wanted: ${JSON.stringify(want)}`);
}

const paidAt = new Date("2026-11-26T10:00:00Z");
const base = { reference: "bill_1", tenantId: "t1", addonKey: null, priceKobo: 500000, feeKobo: 7500, paidAt };

const plan = chargeRevenue({ ...base, kind: "plan" });
check("plan: source", plan.source, "plan");
check("plan: the price is revenue, not price plus fee", plan.amountKobo, 500000);
check("plan: the fee is kept apart", plan.feeKobo, 7500);
check("plan: dated when paid", plan.occurredAt.toISOString(), paidAt.toISOString());
check("plan: through the gateway", plan.method, "knomadpay");

const signup = chargeRevenue({ ...base, kind: "signup" });
check("signup: counted as a plan payment", signup.source, "plan");
check("signup: still told apart by kind", signup.kind, "signup");

// An upgrade's top-up is plan money, told apart from a period by its kind.
const topUp = chargeRevenue({ ...base, kind: "plan_change", priceKobo: 300000 });
check("plan change top-up: counted as plan revenue", topUp.source, "plan");
check("plan change top-up: told apart by kind", topUp.kind, "plan_change");
check("plan change top-up: the top-up price", topUp.amountKobo, 300000);

const addon = chargeRevenue({ ...base, kind: "addon", addonKey: "voucher-generation" });
check("addon: source", addon.source, "addon");
check("addon: kind is the addon key", addon.kind, "voucher-generation");

const bought = chargeRevenue({ ...base, kind: "credits" });
check("credits bought online: source", bought.source, "credits");
check("credits bought online: kind", bought.kind, "online");
check("credits bought online: the price, not price plus fee", bought.amountKobo, 500000);
check("credits bought online: through the gateway", bought.method, "knomadpay");

const grant = creditGrantRevenue({ ledgerEntryId: "L1", tenantId: "t1", amountReceivedKobo: 300000, at: paidAt });
check("credit grant: source", grant.source, "credits");
check("credit grant: amount paid", grant.amountKobo, 300000);
check("credit grant: no gateway fee", grant.feeKobo, 0);
check("credit grant: recorded by hand", grant.method, "manual");

const sale = { reference: "hs_1", tenantId: "t1", amountKobo: 50750, paidAt };
// A sale beyond the customer limit at the overflow rate is its own kind, so it
// can be reported and reconciled on its own (docs/plans/overflow-billing.md).
const overflowSale = commissionRevenue({ ...sale, hasSplit: true, platformShareKobo: 6000, commissionBasis: "overflow" });
check("overflow sale: commission source", overflowSale?.source, "commission");
check("overflow sale: its own kind", overflowSale?.kind, "overflow");
check("overflow sale: the platform's share", overflowSale?.amountKobo, 6000);
check("plan-rate sale: still split", commissionRevenue({ ...sale, hasSplit: true, platformShareKobo: 5000, commissionBasis: "plan" })?.kind, "split");
check("commission: split, the platform's side", commissionRevenue({ ...sale, hasSplit: true, platformShareKobo: 5000 })?.amountKobo, 5000);
check("commission: unsplit, the whole sale", commissionRevenue({ ...sale, hasSplit: false, platformShareKobo: null })?.amountKobo, 50750);
check("commission: split unknown, no entry rather than a zero", commissionRevenue({ ...sale, hasSplit: true, platformShareKobo: null }), null);
check("commission: source", commissionRevenue({ ...sale, hasSplit: true, platformShareKobo: 5000 })?.source, "commission");
check("ids: a sale cannot collide with a charge or a grant",
  new Set([revenueEntryId("sale", "x"), revenueEntryId("charge", "x"), revenueEntryId("credit-grant", "x")]).size, 3);

const orig = { source: "addon" as const, tenantId: "t1", amountKobo: 500000 };
const refund = (amountKobo: number, alreadyRefundedKobo = 0, reason = "Charged twice") =>
  refundRevenue({ originalId: "bill_1", original: orig, alreadyRefundedKobo, amountKobo, reason, at: paidAt });
const full = refund(500000);
check("refund: a negative entry", full.ok && full.entry.amountKobo, -500000);
check("refund: same source and tenant", full.ok && `${full.entry.source}/${full.entry.tenantId}`, "addon/t1");
check("refund: points at the original", full.ok && full.entry.reference, "bill_1");
check("refund: partial, then the rest", refund(200000, 300000).ok, true);
check("refund: never more than is left", refund(200001, 300000).ok, false);
check("refund: never a refund of a refund", refundRevenue({ originalId: "r", original: { ...orig, amountKobo: -5 }, alreadyRefundedKobo: 0, amountKobo: 1, reason: "xyz", at: paidAt }).ok, false);
check("refund: needs a reason", refund(100, 0, " ").ok, false);
check("refund: whole kobo only", refund(10.5).ok, false);

check("ids: a charge is its reference", revenueEntryId("charge", "bill_1"), "bill_1");
check("ids: a grant cannot collide with a charge", revenueEntryId("credit-grant", "bill_1") !== "bill_1", true);
check("ids: stable, so a re-run writes the same entry", revenueEntryId("credit-grant", "L1"), revenueEntryId("credit-grant", "L1"));

console.log(`\n${total - failed}/${total} passed`);
process.exit(failed === 0 ? 0 : 1);
