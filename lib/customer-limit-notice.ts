/**
 * When to tell an owner they are near or at their plan's customer limit:
 * once per crossing, not once per customer, plus one reminder if they stay
 * full.
 *
 * It used to send on every sale by a customer not already counted. With a
 * limit of 100 that was a separate "approaching" email for each of customers
 * 80 to 99, and a "reached" email for every lapsed customer who came back
 * after that.
 *
 * What was last sent is stored on the tenant document as
 * `customerLimitNotice`, together with the limit it was sent for:
 *
 * - Approaching is sent once when the active count first reaches 80%.
 * - Reached is sent once when it first reaches 100%, even after Approaching.
 * - One reminder (`owner.limit_still_reached`) once they have been at the
 *   limit for `CUSTOMER_LIMIT_REMINDER_DAYS` and are still there. A full
 *   tenant is turning people away whom the owner never sees, so silence after
 *   one email is easy to mistake for the problem having gone away. Only one:
 *   after that the owner has been told twice and the dashboard says so too.
 * - Dropping back into the 80-99% band after Reached sends nothing and keeps
 *   the stamp. Seats free themselves as purchases age past 30 days, so a
 *   tenant at the limit can wobble between 99 and 100 for days; resetting
 *   there would bring back the flood this replaced.
 * - Below 80% the stamp is cleared, so the next climb is announced again,
 *   reminder included.
 * - A stamp for a different limit counts as nothing sent. An upgrade or
 *   downgrade is a new limit, so the plan change routes need no extra call.
 *
 * Checked from two places. After a sale by a customer not already counted
 * (lib/voucher-fulfilment.ts), the only thing that can raise the count. And
 * when a brand-new customer is turned away (lib/purchase-eligibility.ts),
 * because a full tenant has almost no such sales and the reminder would
 * otherwise wait for one. That second path also catches a tenant pushed over
 * the limit by a downgrade, who would otherwise never be told.
 *
 * No job notices a drop, because a drop is just the clock passing. The stamp
 * is cleared the next time the count is read here, and a climb always passes
 * through here, so it is always seen after the reset it needs.
 */

import { CUSTOMER_LIMIT_WARNING_SHARE } from "@/lib/active-customers";
import { planUsageState } from "@/lib/plan-limit-catalog";

export type CustomerLimitLevel = "approaching" | "reached";
export type CustomerLimitEmail = CustomerLimitLevel | "reminder";

export interface CustomerLimitNotice {
  level: CustomerLimitLevel;
  /** The limit this was sent for. A different limit means a different crossing. */
  limit: number;
  /** When `level` was sent. Null only between a write and its server timestamp. */
  sentAt: Date | null;
  /** Whether the one reminder has gone for this crossing. */
  reminded: boolean;
}

/** How long at the limit before the one reminder. */
export const CUSTOMER_LIMIT_REMINDER_DAYS = 3;
const REMINDER_MS = CUSTOMER_LIMIT_REMINDER_DAYS * 24 * 60 * 60 * 1000;

/** The same rule the usage panel colours by (lib/plan-limit-catalog.ts), so the two agree. */
export function customerLimitLevel(count: number, limit: number): CustomerLimitLevel | null {
  const state = planUsageState(count, limit, CUSTOMER_LIMIT_WARNING_SHARE);
  if (state === "at" || state === "over") return "reached";
  if (state === "approaching") return "approaching";
  return null;
}

export type CustomerLimitWrite =
  | { kind: "keep" }
  | { kind: "clear" }
  | { kind: "set"; level: CustomerLimitLevel; limit: number }
  | { kind: "remind" };

export interface CustomerLimitDecision {
  /** The email to send now, if any. */
  send: CustomerLimitEmail | null;
  write: CustomerLimitWrite;
}

/** Pure, so `npm run test:customer-limit-notice` can run it without Firestore. */
export function decideCustomerLimitNotice(
  count: number,
  limit: number,
  stored: CustomerLimitNotice | null,
  now: Date
): CustomerLimitDecision {
  const level = customerLimitLevel(count, limit);
  const current = stored && stored.limit === limit ? stored : null;

  if (level === null) return { send: null, write: { kind: stored ? "clear" : "keep" } };

  if (current?.level === "reached") {
    const due =
      level === "reached" &&
      !current.reminded &&
      current.sentAt !== null &&
      now.getTime() - current.sentAt.getTime() >= REMINDER_MS;
    return due ? { send: "reminder", write: { kind: "remind" } } : { send: null, write: { kind: "keep" } };
  }
  if (current?.level === level) return { send: null, write: { kind: "keep" } };
  return { send: level, write: { kind: "set", level, limit } };
}

export function parseCustomerLimitNotice(value: unknown): CustomerLimitNotice | null {
  if (!value || typeof value !== "object") return null;
  const { level, limit, sentAt, reminded } = value as Record<string, unknown>;
  if ((level !== "approaching" && level !== "reached") || typeof limit !== "number") return null;
  const sent =
    sentAt instanceof Date
      ? sentAt
      : typeof (sentAt as { toDate?: unknown })?.toDate === "function"
        ? (sentAt as { toDate: () => Date }).toDate()
        : null;
  return { level, limit, sentAt: sent, reminded: reminded === true };
}

export type CustomerLimitSender = (
  email: CustomerLimitEmail,
  count: number,
  limit: number,
  reachedSince: Date | null
) => Promise<void>;

/**
 * Decides and records against the tenant document, then sends.
 *
 * The notice is claimed in a transaction before anything is sent, so two
 * callers landing together send one email between them. The cost of claiming
 * first is that a send which then fails is not retried; an email sent twice
 * is the more common failure, and the next crossing is announced as normal.
 *
 * `send` is replaceable so the emulator test can see what would have gone
 * out without Mailtrap.
 */
async function applyCustomerLimitNotice(
  tenantId: string,
  limit: number,
  count: number,
  send: CustomerLimitSender
): Promise<CustomerLimitEmail | null> {
  const { sql } = await import("drizzle-orm");
  const { db } = await import("@/lib/db");
  const { tenants } = await import("@/lib/db-schema");
  const { lockTenantFields, setTenantFields } = await import("@/lib/tenant-row");

  // The tenant row is locked for the decision, so two sales crossing the
  // limit at once send one email, not two.
  const outcome = await db().transaction(async (tx) => {
    const tenant = await lockTenantFields(tx, tenantId);
    if (!tenant) return null;
    const stored = parseCustomerLimitNotice(tenant.customerLimitNotice);
    const decision = decideCustomerLimitNotice(count, limit, stored, new Date());
    const { write } = decision;
    if (write.kind === "clear") await setTenantFields(tx, tenantId, { customerLimitNotice: null });
    if (write.kind === "set") {
      await setTenantFields(tx, tenantId, {
        customerLimitNotice: { level: write.level, limit: write.limit, sentAt: new Date(), reminded: false },
      });
    }
    if (write.kind === "remind") {
      await setTenantFields(tx, tenantId, {
        customerLimitNotice: sql`jsonb_set(${tenants.customerLimitNotice}, '{reminded}', 'true'::jsonb)`,
      } as never);
    }
    return decision.send ? { email: decision.send, reachedSince: stored?.sentAt ?? null } : null;
  });

  if (outcome) await send(outcome.email, count, limit, outcome.reachedSince);
  return outcome?.email ?? null;
}

async function sendCustomerLimitEmail(
  tenantId: string,
  ...[email, count, limit, reachedSince]: Parameters<CustomerLimitSender>
): Promise<void> {
  const { notifyLimitApproaching, notifyLimitReached, notifyLimitStillReached } = await import(
    "@/lib/notifications"
  );
  if (email === "approaching") await notifyLimitApproaching(tenantId, "maxCustomers", count, limit);
  else if (email === "reached") await notifyLimitReached(tenantId, "maxCustomers", limit);
  else await notifyLimitStillReached(tenantId, limit, reachedSince);
}

/**
 * For a tenant who sells beyond the limit (overflow billing live for them, or
 * suspended), the emails say so instead: the same crossings and stamp, counted
 * in seats, with the overflow versions of approaching and reached. The
 * three-day reminder is not sent, because nobody is being turned away.
 */
async function sendOverflowLimitEmail(
  tenantId: string,
  feePercent: number | null,
  charging: boolean,
  ...[email, count, limit]: Parameters<CustomerLimitSender>
): Promise<void> {
  if (email === "reminder") return;
  const { notifyOverflowLimit } = await import("@/lib/notifications");
  await notifyOverflowLimit({ tenantId, level: email, count, limit, feePercent, charging });
}

/** After a sale by a customer not already counted: re-count, then decide. */
export async function checkCustomerLimitNotice(
  tenantId: string,
  limit: number,
  send?: CustomerLimitSender
): Promise<CustomerLimitEmail | null> {
  const overflow = await sellsBeyondLimitNow(tenantId);
  if (overflow) {
    const { countSeatsTaken } = await import("@/lib/customer-seats");
    const seats = await countSeatsTaken(tenantId);
    return applyCustomerLimitNotice(
      tenantId,
      overflow.limit,
      seats,
      send ??
        ((...args) => sendOverflowLimitEmail(tenantId, overflow.rate, overflow.state === "live", ...args))
    );
  }
  const { getActiveCustomerCount } = await import("@/lib/firestore-helpers");
  const count = await getActiveCustomerCount(tenantId);
  return applyCustomerLimitNotice(
    tenantId,
    limit,
    count,
    send ?? ((...args) => sendCustomerLimitEmail(tenantId, ...args))
  );
}

/**
 * This tenant's overflow context if they sell beyond the limit now, else
 * null. The switch is read first, from its cache, so a tenant document is
 * read only while overflow is live or suspended. Never throws.
 */
async function sellsBeyondLimitNow(tenantId: string) {
  try {
    const { getPlatformConfig } = await import("@/lib/platform-config");
    const { overflowBilling } = await getPlatformConfig();
    if (overflowBilling !== "live" && overflowBilling !== "suspended") return null;
    const { readTenantFields } = await import("@/lib/tenant-row");
    const { getBillingPlanById } = await import("@/lib/billing-plans");
    const { resolveOverflowContext } = await import("@/lib/customer-seats");
    const { sellsBeyondLimit } = await import("@/lib/overflow");
    const tenant = await readTenantFields(tenantId);
    if (!tenant?.planId) return null;
    const context = await resolveOverflowContext({ tenant, billingPlan: await getBillingPlanById(tenant.planId) });
    return context && sellsBeyondLimit(context.state) ? context : null;
  } catch (error) {
    console.error(`[customer-limit] overflow state for ${tenantId} not resolved:`, error);
    return null;
  }
}

/**
 * How often one process looks at the stamp on behalf of refused customers.
 * A full tenant's portal refuses every newcomer, and the plans preview asks
 * repeatedly; without this each refusal would cost a transaction on the
 * tenant document. An hour is nothing against a three-day reminder.
 */
const REFUSAL_CHECK_MS = 60 * 60 * 1000;
const lastRefusalCheck = new Map<string, number>();

/** Test only: forget the throttle, so each case starts fresh. */
export function resetRefusalThrottle(): void {
  lastRefusalCheck.clear();
}

/**
 * A brand-new customer was just turned away. Sends Reached if nobody has yet
 * (a downgrade past the limit), or the reminder if it is due. Never throws
 * and never delays the refusal: the caller does not await it.
 */
export async function noteCustomerLimitRefusal(
  tenantId: string,
  limit: number,
  count: number,
  send?: CustomerLimitSender
): Promise<CustomerLimitEmail | null> {
  const last = lastRefusalCheck.get(tenantId);
  if (last !== undefined && Date.now() - last < REFUSAL_CHECK_MS) return null;
  lastRefusalCheck.set(tenantId, Date.now());
  try {
    return await applyCustomerLimitNotice(
      tenantId,
      limit,
      count,
      send ?? ((...args) => sendCustomerLimitEmail(tenantId, ...args))
    );
  } catch (error) {
    console.error(`[customer-limit] refusal check failed for ${tenantId}:`, error);
    return null;
  }
}
