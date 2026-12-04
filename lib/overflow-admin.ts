/**
 * The superadmin's view of overflow billing (/superadmin/overflow): every
 * tenant on a plan with a customer limit, what they agreed to, where they
 * stand against their limit right now, and one month's tally.
 *
 * Two things are kept apart on purpose. `agreement` and `state` are the
 * terms: once a tenant has overflow terms they keep them, so `state` stays
 * "live" after they drop back under the limit. `standing` and `beyond` are
 * the customers right now. Only both together mean a sale is being charged
 * today (`chargingNow`).
 *
 * A fixed number of grouped queries whatever the tenant count: no read per
 * tenant.
 */

import { and, desc, eq, gt, gte, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  billingTermsLog,
  customers,
  overflowMonths,
  seatHolds,
  tenants as tenantsTable,
} from "@/lib/db-schema";
import { getAllBillingPlans } from "@/lib/billing-plans";
import { getPlatformConfig } from "@/lib/platform-config";
import { activeCustomerWindowStart, CUSTOMER_LIMIT_WARNING_SHARE } from "@/lib/active-customers";
import { shadowMonth } from "@/lib/customer-seats";
import { previousMonthKey, type MonthKey } from "@/lib/stats-period";
import { parseOverflowTerms, tenantOverflowState, type TenantOverflowState } from "@/lib/overflow";

/** How many months the picker offers, newest last. */
const MONTHS_SHOWN = 12;

/** Where a tenant's active customers stand against the limit they are held to. */
export type OverflowStanding = "beyond" | "at" | "near" | "within";

/**
 * What the tenant agreed to: overflow at a rate, the hard cap, nothing yet
 * but it will start by itself at the limit ("pending"), or nothing at all.
 */
export type OverflowAgreement = "overflow" | "hard_cap" | "pending" | "none";

export interface OverflowTermsLogRow {
  at: string;
  source: string;
  by: string;
  mode: string | null;
  feePercent: number | null;
  maxCustomers: number | null;
  startsAt: string | null;
}

export interface OverflowMonthTally {
  shadowSales: number;
  shadowCommissionKobo: number;
  overflowSales: number;
  overflowCommissionKobo: number;
  refusals: number;
  freshSales: number;
  statementSentAt: string | null;
}

export interface OverflowTenantRow {
  tenantId: string;
  slug: string;
  businessName: string;
  planName: string;
  /** The plan's overflow fee today; the tenant's own is in `terms`. */
  planRate: number | null;
  /** The plan's customer limit today. */
  planLimit: number;
  /** The limit the tenant is held to: their snapshotted one if they have terms, else the plan's. */
  limit: number;
  agreement: OverflowAgreement;
  state: TenantOverflowState;
  terms: { mode: string; feePercent: number | null; maxCustomers: number | null; startsAt: string | null } | null;
  activeCustomers: number;
  /** Active customers holding a seat (not counting checkout holds). */
  seatsHeld: number;
  /** Checkouts holding a seat right now. */
  holds: number;
  /** Active customers past the limit. */
  beyond: number;
  standing: OverflowStanding;
  /** Live terms and customers past the limit: a sale beyond it today would be charged. */
  chargingNow: boolean;
  /**
   * Seats held differ from what the limit says they should be. Can be brief
   * after a tenant drops back under the limit (a customer sold to beyond it
   * gets a seat at their next purchase); a lasting one is a bookkeeping fault.
   */
  seatMismatch: boolean;
  month: OverflowMonthTally;
  termsLog: OverflowTermsLogRow[];
}

export interface OverflowOverview {
  platform: string;
  month: MonthKey;
  currentMonth: MonthKey;
  months: MonthKey[];
  rows: OverflowTenantRow[];
  totals: {
    overflowSales: number;
    overflowCommissionKobo: number;
    shadowSales: number;
    shadowCommissionKobo: number;
    refusals: number;
    beyondTenants: number;
    chargingTenants: number;
    nearTenants: number;
  };
}

/** The months the page can show, oldest first, ending with this one. */
export function overflowMonthsShown(now: Date = new Date()): MonthKey[] {
  const out = [shadowMonth(now)];
  while (out.length < MONTHS_SHOWN) out.unshift(previousMonthKey(out[0]));
  return out;
}

/** The month asked for if the page offers it, otherwise this month. */
export function resolveOverflowMonth(requested: string | undefined, now: Date = new Date()): MonthKey {
  const months = overflowMonthsShown(now);
  return requested && months.includes(requested) ? requested : months[months.length - 1];
}

export function overflowStanding(active: number, limit: number): OverflowStanding {
  if (active > limit) return "beyond";
  if (active === limit) return "at";
  if (active >= limit * CUSTOMER_LIMIT_WARNING_SHARE) return "near";
  return "within";
}

const STANDING_ORDER: Record<OverflowStanding, number> = { beyond: 0, at: 1, near: 2, within: 3 };

function num(value: unknown): number {
  return Number(value ?? 0);
}

function termsField(terms: unknown, key: string): unknown {
  return terms && typeof terms === "object" ? (terms as Record<string, unknown>)[key] : undefined;
}

function isoOrNull(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && !Number.isNaN(new Date(value).getTime())) return new Date(value).toISOString();
  return null;
}

/**
 * Whether seats disagree with the customers in a way that is not the normal
 * lag. Seats are granted at purchase, so below the limit an active customer can
 * lack one until their next sale, and that costs nothing. Not normal: more
 * seats than active customers or the limit allow, or room below the limit
 * while customers are already at it, which sells beyond-limit buyers at the
 * plan rate.
 */
export function seatsOutOfStep(seatsHeld: number, active: number, limit: number): boolean {
  if (seatsHeld > Math.min(active, limit)) return true;
  return active >= limit && seatsHeld < limit;
}

function numOrNull(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

export async function listOverflowTenants(
  requestedMonth?: string,
  now: Date = new Date()
): Promise<OverflowOverview> {
  const months = overflowMonthsShown(now);
  const currentMonth = months[months.length - 1];
  const month = resolveOverflowMonth(requestedMonth, now);
  const windowStart = activeCustomerWindowStart(now);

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
  const limited = tenants.flatMap((t) => {
    const plan = t.planId ? byId.get(t.planId) : undefined;
    return plan && plan.limits.maxCustomers !== null ? [{ tenant: t, plan, planLimit: plan.limits.maxCustomers }] : [];
  });
  const ids = limited.map((l) => l.tenant.id);
  if (ids.length === 0) {
    return {
      platform: config.overflowBilling,
      month,
      currentMonth,
      months,
      rows: [],
      totals: {
        overflowSales: 0,
        overflowCommissionKobo: 0,
        shadowSales: 0,
        shadowCommissionKobo: 0,
        refusals: 0,
        beyondTenants: 0,
        chargingTenants: 0,
        nearTenants: 0,
      },
    };
  }

  const [customerCounts, holdCounts, tallies, logs] = await Promise.all([
    db()
      .select({
        tenantId: customers.tenantId,
        active: sql<number>`count(*)`.mapWith(Number),
        seats: sql<number>`count(*) filter (where ${customers.seatHeld})`.mapWith(Number),
      })
      .from(customers)
      .where(and(inArray(customers.tenantId, ids), gte(customers.lastPurchaseAt, windowStart)))
      .groupBy(customers.tenantId),
    db()
      .select({ tenantId: seatHolds.tenantId, n: sql<number>`count(*)`.mapWith(Number) })
      .from(seatHolds)
      .where(and(inArray(seatHolds.tenantId, ids), gt(seatHolds.expiresAt, now)))
      .groupBy(seatHolds.tenantId),
    db()
      .select()
      .from(overflowMonths)
      .where(and(inArray(overflowMonths.tenantId, ids), eq(overflowMonths.month, month))),
    db()
      .select()
      .from(billingTermsLog)
      .where(inArray(billingTermsLog.tenantId, ids))
      .orderBy(desc(billingTermsLog.at)),
  ]);

  const countsBy = new Map(customerCounts.map((c) => [c.tenantId, c]));
  const holdsBy = new Map(holdCounts.map((h) => [h.tenantId, h.n]));
  const tallyBy = new Map(tallies.map((t) => [t.tenantId, t]));
  const logBy = new Map<string, OverflowTermsLogRow[]>();
  for (const entry of logs) {
    const list = logBy.get(entry.tenantId) ?? [];
    const mode = termsField(entry.terms, "mode");
    list.push({
      at: entry.at.toISOString(),
      source: entry.source,
      by: entry.by,
      mode: typeof mode === "string" ? mode : null,
      feePercent: numOrNull(termsField(entry.terms, "feePercent")),
      maxCustomers: numOrNull(termsField(entry.terms, "maxCustomers")),
      startsAt: isoOrNull(termsField(entry.terms, "startsAt")),
    });
    logBy.set(entry.tenantId, list);
  }

  const rows = limited.map(({ tenant: t, plan, planLimit }): OverflowTenantRow => {
    const terms = parseOverflowTerms(t.overflow);
    const limit = terms?.maxCustomers ?? planLimit;
    const counts = countsBy.get(t.id);
    const activeCustomers = counts?.active ?? 0;
    const seatsHeld = counts?.seats ?? 0;
    const beyond = Math.max(0, activeCustomers - limit);
    const standing = overflowStanding(activeCustomers, limit);
    const state = tenantOverflowState({ platform: config.overflowBilling, terms, now });
    const offersOverflow =
      plan.billingModel !== "free" && plan.overflowFeePercent !== null && plan.overflowFeePercent !== undefined;
    const agreement: OverflowAgreement = terms
      ? terms.mode === "hard_cap" || terms.feePercent === null
        ? "hard_cap"
        : "overflow"
      : offersOverflow
        ? "pending"
        : "none";
    const tally = tallyBy.get(t.id);
    return {
      tenantId: t.id,
      slug: String(t.slug ?? t.id),
      businessName: String(t.businessName ?? ""),
      planName: plan.name,
      planRate: plan.overflowFeePercent ?? null,
      planLimit,
      limit,
      agreement,
      state,
      terms: terms
        ? {
            mode: terms.mode,
            feePercent: terms.feePercent,
            maxCustomers: terms.maxCustomers,
            startsAt: terms.startsAt?.toISOString() ?? null,
          }
        : null,
      activeCustomers,
      seatsHeld,
      holds: holdsBy.get(t.id) ?? 0,
      beyond,
      standing,
      chargingNow: state === "live" && beyond > 0,
      seatMismatch: config.overflowBilling !== "off" && seatsOutOfStep(seatsHeld, activeCustomers, limit),
      month: {
        shadowSales: num(tally?.shadowSales),
        shadowCommissionKobo: num(tally?.shadowCommissionKobo),
        overflowSales: num(tally?.overflowSales),
        overflowCommissionKobo: num(tally?.overflowCommissionKobo),
        refusals: num(tally?.refusals),
        freshSales: num(tally?.freshSales),
        statementSentAt: tally?.statementSentAt?.toISOString() ?? null,
      },
      termsLog: logBy.get(t.id) ?? [],
    };
  });

  // Most urgent first: past the limit (by how far), then at it, near it, then the rest.
  rows.sort(
    (a, b) =>
      STANDING_ORDER[a.standing] - STANDING_ORDER[b.standing] ||
      b.beyond - a.beyond ||
      b.activeCustomers / b.limit - a.activeCustomers / a.limit ||
      a.businessName.localeCompare(b.businessName)
  );

  const sum = (f: (r: OverflowTenantRow) => number) => rows.reduce((s, r) => s + f(r), 0);
  return {
    platform: config.overflowBilling,
    month,
    currentMonth,
    months,
    rows,
    totals: {
      overflowSales: sum((r) => r.month.overflowSales),
      overflowCommissionKobo: sum((r) => r.month.overflowCommissionKobo),
      shadowSales: sum((r) => r.month.shadowSales),
      shadowCommissionKobo: sum((r) => r.month.shadowCommissionKobo),
      refusals: sum((r) => r.month.refusals),
      beyondTenants: rows.filter((r) => r.standing === "beyond").length,
      chargingTenants: rows.filter((r) => r.chargingNow).length,
      nearTenants: rows.filter((r) => r.standing === "at" || r.standing === "near").length,
    },
  };
}
