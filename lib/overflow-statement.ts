/**
 * The monthly overflow statement (`owner.overflow_statement`): last month's
 * sales beyond the customer limit, what went to the platform, and how that
 * compares with the next plan up. The answer to "why was I charged" before
 * anyone asks (docs/billing-and-payments.md, "Overflow billing").
 *
 * Run from the daily `plan-fee-due` cron, not a job of its own: a missed day
 * costs nothing, because it sends for last month whenever it has not yet, and
 * there is no new job to register on cron-job.org. Read from the month's
 * tally (`overflowMonths`), claimed in a transaction before sending
 * (`statementSentAt`), so it goes once per tenant per month however many
 * runs overlap.
 */

import { and, eq, gt, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { overflowMonths, tenants as tenantsTable } from "@/lib/db-schema";
import { getAllBillingPlans, getBillingPlanById } from "@/lib/billing-plans";
import { readOverflowMonth } from "@/lib/customer-seats";
import { notifyOverflowStatement } from "@/lib/notifications";
import { lagosMonths, monthLabel, nextPlanUp, parseOverflowTerms, rateLabel, upgradeNote } from "@/lib/overflow";

/**
 * This month so far, for the settings card: null with no overflow sales yet.
 * The upgrade sentence is the statement's, so the two never disagree.
 */
export async function getOverflowMonthSummary(
  tenantId: string,
  planId: string | null | undefined,
  now: Date = new Date()
): Promise<{ sales: number; commissionKobo: number; upgradeNote: string } | null> {
  try {
    const tally = await readOverflowMonth(tenantId, lagosMonths(now).current);
    const sales = Number(tally?.overflowSales ?? 0);
    if (sales <= 0) return null;
    const commissionKobo = Number(tally?.overflowCommissionKobo ?? 0);
    const plan = planId ? await getBillingPlanById(planId) : null;
    const next = plan ? nextPlanUp(await getAllBillingPlans({ activeOnly: true }), plan) : null;
    return {
      sales,
      commissionKobo,
      upgradeNote: upgradeNote({
        overflowCommissionKobo: commissionKobo,
        next: next && plan ? { name: next.name, monthlyFee: next.monthlyFee, extraFeeKobo: next.monthlyFee - plan.monthlyFee } : null,
      }),
    };
  } catch (error) {
    console.error(`[overflow] month summary for ${tenantId} not read:`, error);
    return null;
  }
}

export async function sendDueOverflowStatements(now: Date, errors: string[]): Promise<number> {
  const month = lagosMonths(now).previous;
  const tenants = await db()
    .select({ id: tenantsTable.id, overflow: tenantsTable.overflow, planId: tenantsTable.planId })
    .from(tenantsTable);
  const plans = await getAllBillingPlans({ activeOnly: true });
  let sent = 0;

  for (const t of tenants) {
    const doc = { id: t.id };
    const terms = parseOverflowTerms(t.overflow);
    // Only tenants who were ever given terms can have been charged.
    if (!terms) continue;
    try {
      // Claimed by the conditional update itself: of two runs at once, one
      // gets the row back and sends, the other gets nothing.
      const [tally] = await db()
        .update(overflowMonths)
        .set({ statementSentAt: now })
        .where(
          and(
            eq(overflowMonths.tenantId, doc.id),
            eq(overflowMonths.month, month),
            gt(overflowMonths.overflowSales, 0),
            isNull(overflowMonths.statementSentAt)
          )
        )
        .returning();
      const claimed = tally
        ? { sales: tally.overflowSales, commissionKobo: tally.overflowCommissionKobo, rates: tally.ratesCharged }
        : null;
      if (!claimed) continue;

      const plan = t.planId ? await getBillingPlanById(t.planId) : null;
      const next = plan ? nextPlanUp(plans, plan) : null;
      await notifyOverflowStatement({
        tenantId: doc.id,
        monthLabel: monthLabel(month),
        overflowSales: claimed.sales,
        commissionKobo: claimed.commissionKobo,
        // The month's own rates, not today's terms (a plan change since would misreport them).
        feeLabel: rateLabel(claimed.rates, terms.feePercent),
        upgradeNote: upgradeNote({
          overflowCommissionKobo: claimed.commissionKobo,
          next: next && plan ? { name: next.name, monthlyFee: next.monthlyFee, extraFeeKobo: next.monthlyFee - plan.monthlyFee } : null,
        }),
      });
      sent++;
    } catch (error) {
      errors.push(`overflow statement ${doc.id}: ${String(error)}`);
    }
  }
  return sent;
}
