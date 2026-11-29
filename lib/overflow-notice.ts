/**
 * The overflow notice: telling one tenant that, from now, customers beyond
 * their limit can buy instead
 * of being turned away (docs/billing-and-payments.md, "Overflow billing").
 *
 * Sending it is what gives a tenant terms (`Tenant.overflow`): their plan's
 * overflow rate and customer limit as of today, "keep selling" as the default
 * (overflow decision D2: on from the notice, with an opt-out at any time), and a
 * start date of now. Logged as source "notice". The email carries their own numbers from
 * the shadow phase (`overflowMonths`), so the choice is made on their data.
 *
 * Once only: a tenant who already has terms is left alone. A dry run returns
 * exactly what would be written and said, and writes nothing.
 */

import { adminDb } from "@/lib/firebase-admin";
import { COLLECTIONS } from "@/lib/firebase-collections";
import { getAllBillingPlans, getBillingPlanById } from "@/lib/billing-plans";
import { overflowMonthRef } from "@/lib/customer-seats";
import { writeOverflowTerms } from "@/lib/overflow-terms";
import { notifyOverflowNotice } from "@/lib/notifications";
import {
  lagosMonths,
  nextPlanUp,
  OVERFLOW_TERMS_VERSION,
  parseOverflowTerms,
  shadowSummaryNote,
  upgradeNote,
  type TenantOverflowTerms,
} from "@/lib/overflow";

export type NoticeOutcome =
  | { status: "sent" | "preview"; terms: TenantOverflowTerms; shadowSummary: string; upgradeNote: string }
  | { status: "already"; startsAt: Date | null }
  | { status: "skipped"; reason: "no_tenant" | "no_limit" | "free_plan" | "no_overflow_fee" };

export async function sendOverflowNotice(input: {
  tenantId: string;
  /** The superadmin's uid. */
  by: string;
  dryRun: boolean;
  now?: Date;
}): Promise<NoticeOutcome> {
  const now = input.now ?? new Date();
  const tenantRef = adminDb.collection(COLLECTIONS.TENANTS).doc(input.tenantId);
  const tenant = (await tenantRef.get()).data();
  if (!tenant) return { status: "skipped", reason: "no_tenant" };
  const existing = parseOverflowTerms(tenant.overflow);
  if (existing) return { status: "already", startsAt: existing.startsAt };

  const plan = tenant.planId ? await getBillingPlanById(tenant.planId) : null;
  if (!plan || plan.limits.maxCustomers === null) return { status: "skipped", reason: "no_limit" };
  if (plan.billingModel === "free") return { status: "skipped", reason: "free_plan" };
  if (plan.overflowFeePercent === null || plan.overflowFeePercent === undefined) {
    return { status: "skipped", reason: "no_overflow_fee" };
  }

  const terms: TenantOverflowTerms = {
    mode: "overflow",
    feePercent: plan.overflowFeePercent,
    maxCustomers: plan.limits.maxCustomers,
    termsVersion: OVERFLOW_TERMS_VERSION,
    // From now: the notice informs, and overflow starts with it (decision D2).
    // The tenant can choose the hard cap at any time from Settings.
    startsAt: now,
  };

  // Their numbers since the start of last month, from the shadow tallies.
  const months = lagosMonths(now);
  const [prev, curr] = await Promise.all([
    overflowMonthRef(input.tenantId, months.previous).get(),
    overflowMonthRef(input.tenantId, months.current).get(),
  ]);
  const sum = (field: string) => Number(prev.get(field) ?? 0) + Number(curr.get(field) ?? 0);
  const wouldBe = sum("shadowCommissionKobo");
  const shadowSummary = shadowSummaryNote({
    periodLabel: months.sinceLabel,
    overflowSales: sum("shadowSales"),
    wouldBeCommissionKobo: wouldBe,
    refusals: sum("refusals"),
    feePercent: terms.feePercent!,
  });
  const next = nextPlanUp(await getAllBillingPlans({ activeOnly: true }), plan);
  const upgrade = upgradeNote({
    overflowCommissionKobo: wouldBe,
    next: next ? { name: next.name, monthlyFee: next.monthlyFee, extraFeeKobo: next.monthlyFee - plan.monthlyFee } : null,
  });

  if (input.dryRun) return { status: "preview", terms, shadowSummary, upgradeNote: upgrade };

  const written = await adminDb.runTransaction(async (tx) => {
    // Re-read: another notice may have landed since.
    if (parseOverflowTerms((await tx.get(tenantRef)).data()?.overflow)) return false;
    writeOverflowTerms(tx, input.tenantId, { terms, source: "notice", by: input.by, at: now });
    return true;
  });
  if (!written) return { status: "already", startsAt: null };

  await notifyOverflowNotice({
    tenantId: input.tenantId,
    limitValue: terms.maxCustomers!,
    feePercent: terms.feePercent!,
    startsAt: terms.startsAt!,
    shadowSummary,
    upgradeNote: upgrade,
  });
  return { status: "sent", terms, shadowSummary, upgradeNote: upgrade };
}
