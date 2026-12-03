/**
 * How much of each plan limit a tenant is using: what the usage panel on the
 * settings page, the customer-limit notice on every admin page and the
 * downgrade warning all read.
 *
 * **Counted the way enforcement counts.** Active customers through
 * `getActiveCustomerCount`, the query `lib/purchase-eligibility.ts` refuses
 * on; routers and locations through `planLimitCounted`, the collection a
 * create is refused on; generated codes through `getGenerationQuota`, which
 * the generate page uses. A panel saying "48 of 50" while the portal turns
 * people away would be worse than no panel, and `npm run test:customer-limit`
 * checks the two agree against the emulator.
 *
 * Wording and thresholds are in `lib/plan-limit-catalog.ts`.
 */

import { getBillingPlanById } from "@/lib/billing-plans";
import { getActiveCustomerCount } from "@/lib/firestore-helpers";
import { adminDb } from "@/lib/firebase-admin";
import { TENANT_COLLECTIONS } from "@/lib/firebase-collections";
import {
  ACTIVE_CUSTOMER_WINDOW_DAYS,
  activeCustomerWindowStart,
} from "@/lib/active-customers";
import { createDocCache } from "@/lib/doc-cache";
import { planLimitCounted } from "@/lib/plan-resource-limit-check";
import { getGenerationQuota } from "@/lib/voucher-generation";
import { hasAddon } from "@/lib/entitlements";
import { VOUCHER_GENERATION_ADDON } from "@/lib/addon-catalog";
import { getTenantDocById } from "@/lib/tenant-cache";
import { countSeatsTaken, resolveOverflowContext, type OverflowContext } from "@/lib/customer-seats";
import { sellsBeyondLimit } from "@/lib/overflow";
import { getPlatformConfig } from "@/lib/platform-config";
import type { TenantUsage } from "@/lib/plan-change";
import {
  PLAN_LIMIT_CATALOG,
  needsAttention,
  planUsageState,
  type PlanLimitKey,
  type PlanUsageState,
} from "@/lib/plan-limit-catalog";

const DAY_MS = 24 * 60 * 60 * 1000;

async function countResource(tenantId: string, key: "maxRouters" | "maxLocations"): Promise<number> {
  return (await planLimitCounted(tenantId, key).count().get()).data().count;
}

/**
 * The three counts a downgrade is measured against, live and with no plan
 * needed: the plan-change route compares them with the plan being moved to.
 */
export async function countTenantUsage(tenantId: string): Promise<TenantUsage> {
  const [customers, routers, locations] = await Promise.all([
    getActiveCustomerCount(tenantId),
    countResource(tenantId, "maxRouters"),
    countResource(tenantId, "maxLocations"),
  ]);
  return { customers, routers, locations };
}

/** One row of the usage panel. Plain data, so it can cross to a client component. */
export interface PlanUsageLine {
  key: PlanLimitKey;
  used: number;
  allowed: number | null;
  state: PlanUsageState;
  /** Customers only, and only when near or at the limit: when the oldest active purchase ages out. */
  nextSeatFreesAt?: string | null;
  /** Generated codes only. */
  credits?: number;
  cycleEnd?: string;
  /**
   * Customers only, for a tenant who sells beyond the limit (overflow billing
   * live for them, or suspended). Then `used` is seats taken and `allowed` the
   * limit they were told, because counting every active customer would show
   * the ones sold to beyond the limit as a breach. `charging` false is the
   * platform's suspension.
   */
  overflow?: { feePercent: number | null; charging: boolean };
}

export interface PlanUsage {
  planName: string | null;
  lines: PlanUsageLine[];
}

/**
 * When the next seat frees: the oldest purchase still inside the window,
 * plus the window. A range and an order on the same field ride the automatic
 * single-field index.
 */
async function nextSeatFreesAt(tenantId: string, now: Date): Promise<string | null> {
  const oldest = await adminDb
    .collection(TENANT_COLLECTIONS.customers(tenantId))
    .where("lastPurchaseAt", ">=", activeCustomerWindowStart(now))
    .orderBy("lastPurchaseAt", "asc")
    .limit(1)
    .get();
  const at = oldest.docs[0]?.data().lastPurchaseAt?.toDate?.() as Date | undefined;
  return at ? new Date(at.getTime() + ACTIVE_CUSTOMER_WINDOW_DAYS * DAY_MS).toISOString() : null;
}

/**
 * Overflow billing for this tenant now, when they sell beyond the limit;
 * otherwise null and the customer limit reads as it always has. One count,
 * everywhere: the panel, the banner and the limit
 * emails all come through here or `checkCustomerLimitNotice`.
 */
async function sellingBeyondLimit(tenantId: string, planId: string): Promise<OverflowContext | null> {
  try {
    // The switch first, from its cache: only while overflow is live or
    // suspended does anyone sell beyond a limit, so only then is the tenant
    // document read, on what is every admin page.
    const { overflowBilling } = await getPlatformConfig();
    if (overflowBilling !== "live" && overflowBilling !== "suspended") return null;
    const [tenant, plan] = await Promise.all([getTenantDocById(tenantId), getBillingPlanById(planId)]);
    if (!tenant) return null;
    const context = await resolveOverflowContext({ tenant, billingPlan: plan });
    return context && sellsBeyondLimit(context.state) ? context : null;
  } catch (error) {
    console.error(`[plan-usage] overflow state for ${tenantId} not resolved:`, error);
    return null;
  }
}

async function readCustomerLine(
  tenantId: string,
  allowed: number | null,
  overflow: OverflowContext | null = null,
  { alwaysNextSeat = false } = {}
): Promise<PlanUsageLine> {
  const now = new Date();
  if (overflow) {
    const used = await countSeatsTaken(tenantId, now);
    return {
      key: "maxCustomers",
      used,
      allowed: overflow.limit,
      state: planUsageState(used, overflow.limit, PLAN_LIMIT_CATALOG.maxCustomers.warnAt),
      nextSeatFreesAt: null,
      overflow: { feePercent: overflow.rate, charging: overflow.state === "live" },
    };
  }
  const used = await getActiveCustomerCount(tenantId, now);
  const state = planUsageState(used, allowed, PLAN_LIMIT_CATALOG.maxCustomers.warnAt);
  return {
    key: "maxCustomers",
    used,
    allowed,
    state,
    // The notice only needs it near the limit. The settings panel always
    // shows it, so an owner sees the count fall on its own.
    nextSeatFreesAt:
      allowed !== null && (alwaysNextSeat || needsAttention(state))
        ? await nextSeatFreesAt(tenantId, now)
        : null,
  };
}

/**
 * The customer line on its own, cached for a minute: the notice renders on
 * every admin page, and a sale moving the count a minute late is nothing
 * against a 30-day window. Keyed by plan too, so a plan change shows at once
 * without depending on every writer remembering to invalidate.
 */
const customerCache = createDocCache<PlanUsageLine>(60 * 1000);

export async function getCustomerUsage(
  tenantId: string,
  planId: string | null | undefined
): Promise<PlanUsageLine | null> {
  const plan = planId ? await getBillingPlanById(planId) : null;
  if (!plan) return null;
  const allowed = plan.limits.maxCustomers;
  const overflow = await sellingBeyondLimit(tenantId, plan.id);
  // Keyed by the state too, so moving into or out of overflow shows at once.
  return customerCache.get(`${tenantId}:${planId}:${overflow?.state ?? "cap"}`, () =>
    readCustomerLine(tenantId, allowed, overflow)
  );
}

/**
 * Every limit, counted live. The settings page calls this, and its customer
 * line replaces the cached one so the notice and the panel show the same
 * number straight after.
 */
export async function getPlanUsage(
  tenantId: string,
  planId: string | null | undefined
): Promise<PlanUsage> {
  const plan = planId ? await getBillingPlanById(planId) : null;
  if (!plan) return { planName: null, lines: [] };
  const { limits } = plan;

  const resource = async (key: "maxRouters" | "maxLocations"): Promise<PlanUsageLine> => {
    const used = await countResource(tenantId, key);
    return { key, used, allowed: limits[key], state: planUsageState(used, limits[key], null) };
  };

  // Generation is an addon. A tenant without it has nothing to count, and a
  // "0 of 0" row would read as a limit they had used up.
  const codes = async (): Promise<PlanUsageLine | null> => {
    if (!(await hasAddon(tenantId, VOUCHER_GENERATION_ADDON))) return null;
    const quota = await getGenerationQuota(tenantId);
    return {
      key: "maxGeneratedVouchers",
      used: quota.usedThisCycle,
      allowed: quota.allowance,
      state: planUsageState(quota.usedThisCycle, quota.allowance, null),
      credits: quota.credits,
      cycleEnd: quota.cycleEnd,
    };
  };

  const overflow = await sellingBeyondLimit(tenantId, plan.id);
  const customerKey = `${tenantId}:${planId}:${overflow?.state ?? "cap"}`;
  customerCache.invalidate(customerKey);
  const [customers, routers, locations, generated] = await Promise.all([
    customerCache.get(customerKey, () =>
      readCustomerLine(tenantId, limits.maxCustomers, overflow, { alwaysNextSeat: true })
    ),
    resource("maxRouters"),
    resource("maxLocations"),
    codes(),
  ]);

  return {
    planName: plan.name,
    lines: [customers, routers, locations, ...(generated ? [generated] : [])],
  };
}
