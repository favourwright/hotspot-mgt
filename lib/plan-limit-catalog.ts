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
  /** The usage panel's row name. */
  label: string;
  nouns: { one: string; many: string };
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
  /** The share at which the row turns to a warning; null for none. */
  warnAt: number | null;
  /** Where in the tenant admin the owner manages what is counted. */
  managePath: string | null;
}

export const PLAN_LIMIT_CATALOG: Record<PlanLimitKey, PlanLimitDefinition> = {
  maxCustomers: {
    key: "maxCustomers",
    label: "Active customers",
    nouns: { one: "active customer", many: ACTIVE_CUSTOMER_LIMIT_NOUN },
    counts: `Customers who paid in the last ${ACTIVE_CUSTOMER_WINDOW_DAYS} days.`,
    stops: "sales",
    atLimit:
      "Brand-new customers are turned away before they can pay. Returning customers can always buy.",
    frees: `A seat frees when a customer goes ${ACTIVE_CUSTOMER_WINDOW_DAYS} days without buying.`,
    warnAt: CUSTOMER_LIMIT_WARNING_SHARE,
    managePath: "/admin/users",
  },
  maxRouters: {
    key: "maxRouters",
    label: "Routers",
    nouns: { one: "router", many: "routers" },
    counts: "Every router you have registered, switched on or off.",
    stops: "adding",
    atLimit: "Your routers keep running. You can't register another.",
    frees: "Deleting a router you no longer use frees its seat.",
    warnAt: null,
    managePath: "/admin/routers",
  },
  maxLocations: {
    key: "maxLocations",
    label: "Locations",
    nouns: { one: "location", many: "locations" },
    counts: "Every location you have added, switched on or off.",
    stops: "adding",
    atLimit: "Your locations keep running. You can't add another.",
    frees: "Deleting a location you no longer use frees its seat.",
    warnAt: null,
    managePath: "/admin/locations",
  },
  maxGeneratedVouchers: {
    key: "maxGeneratedVouchers",
    label: "Generated codes",
    nouns: { one: "generated code", many: "generated codes" },
    counts: "Codes you generate to print and sell yourself, this billing cycle.",
    stops: "adding",
    atLimit: "Codes already printed keep working. Generating more uses your credits.",
    frees: "Your allowance resets at the start of each billing cycle.",
    warnAt: null,
    managePath: "/admin/generate",
  },
};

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
