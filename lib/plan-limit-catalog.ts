/**
 * Every limit a billing plan can set, described once.
 *
 * What a limit is called, what it counts, what happens at it and when it
 * frees up used to live wherever each was needed: the refusal message, the
 * downgrade warning, the limit emails, the plan cards. They drifted, and two
 * limits were advertised for months while nothing enforced them. The usage
 * panel on the settings page reads everything from here, and so should any
 * new reader.
 *
 * `npm run test:plan-usage` fails if a key of `BillingPlanLimitsSchema` has
 * no entry, so a new limit cannot ship undescribed.
 *
 * Holds no Firestore import: the counting is in `lib/plan-usage.ts`, and
 * client components can share the wording.
 *
 * `null` is unlimited for every limit. Zero is only possible for
 * `maxGeneratedVouchers` ("none included, credits only"); the others are
 * positive by schema. So zero means none, never unlimited, everywhere.
 */

import {
  ACTIVE_CUSTOMER_LIMIT_NOUN,
  ACTIVE_CUSTOMER_WINDOW_DAYS,
  CUSTOMER_LIMIT_WARNING_SHARE,
} from "@/lib/active-customers";

export const PLAN_LIMIT_KEYS = [
  "maxCustomers",
  "maxRouters",
  "maxLocations",
  "maxGeneratedVouchers",
] as const;
export type PlanLimitKey = (typeof PLAN_LIMIT_KEYS)[number];

export interface PlanLimitDefinition {
  key: PlanLimitKey;
  /** The row name, wherever limits are listed: usage panel, downgrade warning, plan editor. */
  label: string;
  /**
   * The row name in the tenant's usage panel, where `label` alone misleads.
   * "Active customers" there read as customers with a plan still running, so
   * a count that held for 30 days after a run of daily plans looked stuck.
   */
  usageLabel?: string;
  /** Said after the label where the period matters, as "Active customers (last 30 days)". */
  qualifier: string | null;
  /** What is counted now: "43 of 50 active customers". */
  nouns: { one: string; many: string };
  /** What a plan allows, on plan cards: "Up to 50 active customers (last 30 days)". */
  allowanceNouns: { one: string; many: string };
  /** In "your customer limit", in the limit emails' subject and lead. */
  limitName: string;
  /** What is counted, in the owner's terms. Shown under the row. */
  counts: string;
  /**
   * What reaching it stops. `sales` is the only kind that costs the tenant
   * money without them seeing it happen, so it is the one shown in red and
   * the one with a notice on every admin page.
   */
  stops: "sales" | "adding";
  /** What happens at the limit, one sentence, second person. */
  atLimit: string;
  /** How a seat comes back. */
  frees: string;
  /** Over the limit after a downgrade: what still works and what stops, and until when. */
  whileOver: (allowed: number) => string;
  /** The share at which the row turns to a warning; null for none. */
  warnAt: number | null;
  /** Where in the tenant admin the owner manages what is counted. */
  managePath: string | null;
}

export const PLAN_LIMIT_CATALOG: Record<PlanLimitKey, PlanLimitDefinition> = {
  maxCustomers: {
    key: "maxCustomers",
    label: "Active customers",
    usageLabel: `Customers who paid in the last ${ACTIVE_CUSTOMER_WINDOW_DAYS} days`,
    qualifier: `last ${ACTIVE_CUSTOMER_WINDOW_DAYS} days`,
    nouns: { one: "active customer", many: "active customers" },
    allowanceNouns: {
      one: `active customer (last ${ACTIVE_CUSTOMER_WINDOW_DAYS} days)`,
      many: ACTIVE_CUSTOMER_LIMIT_NOUN,
    },
    limitName: "customer",
    counts: `Each customer counts for ${ACTIVE_CUSTOMER_WINDOW_DAYS} days after their last purchase, however long the plan they bought lasts.`,
    stops: "sales",
    atLimit:
      "Brand-new customers are turned away before they can pay. Returning customers can always buy.",
    frees: `A seat frees when a customer goes ${ACTIVE_CUSTOMER_WINDOW_DAYS} days without buying.`,
    whileOver: (allowed) =>
      `Customers you already have keep buying as normal. New customers won't be able to buy until fewer than ${allowed} have bought in the last ${ACTIVE_CUSTOMER_WINDOW_DAYS} days.`,
    warnAt: CUSTOMER_LIMIT_WARNING_SHARE,
    managePath: "/admin/users",
  },
  maxRouters: {
    key: "maxRouters",
    label: "Routers",
    qualifier: null,
    nouns: { one: "router", many: "routers" },
    allowanceNouns: { one: "router", many: "routers" },
    limitName: "router",
    counts: "Every router you have registered, switched on or off.",
    stops: "adding",
    atLimit: "Your routers keep running. You can't register another.",
    frees: "Deleting a router you no longer use frees its seat.",
    whileOver: (allowed) =>
      `Your routers keep running. You won't be able to register another until you're down to ${allowed}.`,
    warnAt: null,
    managePath: "/admin/routers",
  },
  maxLocations: {
    key: "maxLocations",
    label: "Locations",
    qualifier: null,
    nouns: { one: "location", many: "locations" },
    allowanceNouns: { one: "location", many: "locations" },
    limitName: "location",
    counts: "Every location you have added, switched on or off.",
    stops: "adding",
    atLimit: "Your locations keep running. You can't add another.",
    frees: "Deleting a location you no longer use frees its seat.",
    whileOver: (allowed) =>
      `Your locations keep running. You won't be able to add another until you're down to ${allowed}.`,
    warnAt: null,
    managePath: "/admin/locations",
  },
  maxGeneratedVouchers: {
    key: "maxGeneratedVouchers",
    label: "Generated codes",
    qualifier: "per billing cycle",
    nouns: { one: "generated code", many: "generated codes" },
    allowanceNouns: { one: "generated code a cycle", many: "generated codes a cycle" },
    limitName: "generated code",
    counts: "Codes you generate to print and sell yourself, this billing cycle.",
    stops: "adding",
    atLimit: "Codes already printed keep working. Generating more uses your credits.",
    frees: "Your allowance resets at the start of each billing cycle.",
    whileOver: () =>
      "Codes already printed keep working. New codes come from your credits until the next cycle.",
    warnAt: null,
    managePath: "/admin/generate",
  },
};

/**
 * The limits a plan card lists, in its order: the ones somebody choosing a
 * plan is most likely to be disqualified by. Generated codes are left off
 * because generation is an addon, sold on its own page.
 */
export const PLAN_CARD_LIMITS = ["maxLocations", "maxRouters", "maxCustomers"] as const;
export type PlanCardLimitKey = (typeof PLAN_CARD_LIMITS)[number];

/** "Active customers (last 30 days)", or the bare label. */
export function limitLabel(key: PlanLimitKey, { qualified = false } = {}): string {
  const { label, qualifier } = PLAN_LIMIT_CATALOG[key];
  return qualified && qualifier ? `${label} (${qualifier})` : label;
}

/**
 * The plan-card noun for an allowance, singular only for exactly one. With no
 * cap the period means nothing, so it is the bare noun: "Unlimited active
 * customers", not "Unlimited active customers (last 30 days)".
 */
export function allowanceNoun(key: PlanLimitKey, cap: number | null): string {
  if (cap === null || cap === undefined) return PLAN_LIMIT_CATALOG[key].nouns.many;
  const { one, many } = PLAN_LIMIT_CATALOG[key].allowanceNouns;
  return cap === 1 ? one : many;
}

/** "Up to 50 active customers (last 30 days)", or "Unlimited routers". */
export function allowanceText(key: PlanLimitKey, cap: number | null | undefined): string {
  return cap === null || cap === undefined
    ? `Unlimited ${allowanceNoun(key, null)}`
    : `Up to ${cap} ${allowanceNoun(key, cap)}`;
}

/**
 * Where a count stands against its limit.
 *
 * `unlimited` for null, `none` for a limit of zero with nothing used. Over
 * is real: a downgrade keeps what the tenant already has.
 */
export type PlanUsageState = "unlimited" | "none" | "ok" | "approaching" | "at" | "over";

export function planUsageState(
  used: number,
  allowed: number | null,
  warnAt: number | null
): PlanUsageState {
  if (allowed === null) return "unlimited";
  if (allowed === 0 && used === 0) return "none";
  if (used > allowed) return "over";
  if (used === allowed) return "at";
  if (warnAt !== null && used >= Math.ceil(allowed * warnAt)) return "approaching";
  return "ok";
}

/** Whether a state needs the owner's attention: it changes the row's colour and words. */
export function needsAttention(state: PlanUsageState): boolean {
  return state === "approaching" || state === "at" || state === "over";
}

/**
 * The customer limit's wording for a tenant who sells beyond it (overflow
 * billing live for them, or suspended: docs/billing-and-payments.md). The
 * hard-cap wording above ("turned away") would be false for them. `charging`
 * false is the platform's suspension: they still sell, at the plan rate.
 */
export const CUSTOMER_OVERFLOW = {
  atLimit: (feePercent: number | null, charging: boolean): string =>
    charging && feePercent !== null
      ? `New customers can still buy. ${feePercent}% of each of their sales goes to OgaWiFi while you are over your limit.`
      : "New customers can still buy. The overflow fee is paused, so their sales are at your usual rate.",
  approaching: (left: number, feePercent: number | null, charging: boolean): string =>
    charging && feePercent !== null
      ? `After ${left} more new ${left === 1 ? "customer" : "customers"}, new customers can still buy, with ${feePercent}% of their sales going to OgaWiFi.`
      : `After ${left} more new ${left === 1 ? "customer" : "customers"}, new customers can still buy.`,
  whileOver: (allowed: number, feePercent: number): string =>
    `Customers you already have keep buying as normal. While more than ${allowed} have bought in the last ${ACTIVE_CUSTOMER_WINDOW_DAYS} days, new customers can still buy, with ${feePercent}% of their sales going to OgaWiFi.`,
};
