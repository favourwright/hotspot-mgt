/**
 * The superadmin's view of overflow billing (/superadmin/overflow): every
 * tenant on a plan with a customer limit, where their overflow stands, their
 * seats against their active customers (the check that seats were given out right), and this
 * month's tallies. Read-only, and superadmin only, so a read per tenant is
 * acceptable here.
 */

import { db } from "@/lib/db";
import { tenants as tenantsTable } from "@/lib/db-schema";
import { getAllBillingPlans } from "@/lib/billing-plans";
import { getPlatformConfig } from "@/lib/platform-config";
import { getActiveCustomerCount } from "@/lib/firestore-helpers";
import { countSeatsTaken, readOverflowMonth, shadowMonth } from "@/lib/customer-seats";
import { parseOverflowTerms, tenantOverflowState, type TenantOverflowState } from "@/lib/overflow";

export interface OverflowTenantRow {
  tenantId: string;
  slug: string;
  businessName: string;
  planName: string;
  limit: number;
  /** The plan's overflow fee today; the tenant's own is in `terms`. */
  planRate: number | null;
  state: TenantOverflowState;
  terms: { mode: string; feePercent: number | null; maxCustomers: number | null; startsAt: string | null } | null;
  seatsTaken: number;
  activeCustomers: number;
  month: {
    shadowSales: number;
    shadowCommissionKobo: number;
    overflowSales: number;
    overflowCommissionKobo: number;
    refusals: number;
    freshSales: number;
  };
  /** No terms yet, on a plan that offers overflow: it starts by itself at the limit while charging. */
  noticeable: boolean;
}

export async function listOverflowTenants(now: Date = new Date()): Promise<{
  platform: string;
  month: string;
  rows: OverflowTenantRow[];
}> {
  const [config, plans, tenants] = await Promise.all([
    getPlatformConfig(),
    getAllBillingPlans(),
    db()
      .select({
        id: tenantsTable.id,
        slug: tenantsTable.slug,
        businessName: tenantsTable.businessName,
        planId: tenantsTable.planId,
        overflow: tenantsTable.overflow,
      })
      .from(tenantsTable),
  ]);
  const byId = new Map(plans.map((p) => [p.id, p]));
  const month = shadowMonth(now);

  const rows = await Promise.all(
    tenants.map(async (t): Promise<OverflowTenantRow | null> => {
      const doc = { id: t.id };
      const plan = t.planId ? byId.get(t.planId) : undefined;
      if (!plan || plan.limits.maxCustomers === null) return null;
      const terms = parseOverflowTerms(t.overflow);
      const [seatsTaken, activeCustomers, tally] = await Promise.all([
        countSeatsTaken(doc.id, now),
        getActiveCustomerCount(doc.id, now),
        readOverflowMonth(doc.id, month),
      ]);
      const n = (field: "shadowSales" | "shadowCommissionKobo" | "overflowSales" | "overflowCommissionKobo" | "refusals" | "freshSales") =>
        Number(tally?.[field] ?? 0);
      return {
        tenantId: doc.id,
        slug: String(t.slug ?? doc.id),
        businessName: String(t.businessName ?? ""),
        planName: plan.name,
        limit: plan.limits.maxCustomers,
        planRate: plan.overflowFeePercent ?? null,
        state: tenantOverflowState({ platform: config.overflowBilling, terms, now }),
        terms: terms
          ? {
              mode: terms.mode,
              feePercent: terms.feePercent,
              maxCustomers: terms.maxCustomers,
              startsAt: terms.startsAt?.toISOString() ?? null,
            }
          : null,
        seatsTaken,
        activeCustomers,
        month: {
          shadowSales: n("shadowSales"),
          shadowCommissionKobo: n("shadowCommissionKobo"),
          overflowSales: n("overflowSales"),
          overflowCommissionKobo: n("overflowCommissionKobo"),
          refusals: n("refusals"),
          freshSales: n("freshSales"),
        },
        noticeable:
          !terms && plan.billingModel !== "free" && plan.overflowFeePercent !== null && plan.overflowFeePercent !== undefined,
      };
    })
  );
  return {
    platform: config.overflowBilling,
    month,
    rows: rows.filter((r): r is OverflowTenantRow => r !== null).sort((a, b) => a.businessName.localeCompare(b.businessName)),
  };
}
