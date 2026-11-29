/**
 * Starting overflow billing for one tenant, and telling them
 * (docs/billing-and-payments.md, "Overflow billing").
 *
 * Automatic: called by the purchase check the first time a tenant with no
 * terms is at their customer limit while overflow billing is charging
 * (lib/purchase-eligibility.ts). It gives them terms (`Tenant.overflow`):
 * their plan's overflow rate and limit as of now, "keep selling", in force at
 * once (overflow decision D2: the notice informs, with an opt-out at any time).
 * Logged as source "auto". Then `owner.overflow_notice` tells them it has
 * started, with their own numbers from the tally and how to keep the hard cap.
 *
 * Once only: the transaction re-reads the terms, so two buyers at the limit
 * together start it once and send one email. A tenant who already has terms,
 * hard cap included, is left alone.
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
  | { status: "sent"; terms: TenantOverflowTerms; shadowSummary: string; upgradeNote: string }
  | { status: "already"; startsAt: Date | null }
  | { status: "skipped"; reason: "no_tenant" | "no_limit" | "free_plan" | "no_overflow_fee" };

export async function startOverflowWithNotice(input: {
  tenantId: string;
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

  const written = await adminDb.runTransaction(async (tx) => {
    // Re-read: another buyer at the limit may have started it a moment ago.
    if (parseOverflowTerms((await tx.get(tenantRef)).data()?.overflow)) return false;
    writeOverflowTerms(tx, input.tenantId, { terms, source: "auto", by: "system", at: now });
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
