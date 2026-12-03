/**
 * The plan limit catalog covers every limit a plan can set, and usage states
 * read the same way the limit emails do. No Firestore: the counts against a
 * real database are in test-customer-limit.mts.
 *
 * Run: npm run test:plan-usage
 */
import { BillingPlanLimitsSchema } from "../types/schemas";
import {
  PLAN_CARD_LIMITS,
  PLAN_LIMIT_CATALOG,
  PLAN_LIMIT_KEYS,
  allowanceText,
  limitLabel,
  planUsageState,
} from "../lib/plan-limit-catalog";
import { planBullets } from "../lib/billing-plan-display";
import { describePlanDowngrade } from "../lib/plan-change";
import { customerLimitLevel } from "../lib/customer-limit-notice";

// Built from char codes so this file holds no dash itself.
const DASH = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);

let failures = 0;
let passed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed++;
  else {
    failures++;
    console.log(`FAIL  ${name}${detail ? `: ${detail}` : ""}`);
  }
}

// A limit added to plans must be described before it can ship, or it shows
// up nowhere an owner can see it.
const schemaKeys = Object.keys(BillingPlanLimitsSchema.shape).sort();
check(
  "every plan limit has a catalog entry, and nothing else does",
  JSON.stringify([...PLAN_LIMIT_KEYS].sort()) === JSON.stringify(schemaKeys),
  `schema ${schemaKeys.join(",")} vs catalog ${PLAN_LIMIT_KEYS.join(",")}`
);
for (const key of PLAN_LIMIT_KEYS) {
  const entry = PLAN_LIMIT_CATALOG[key];
  check(`${key}: entry is keyed by itself`, entry.key === key);
  const texts = {
    label: entry.label,
    usageLabel: entry.usageLabel ?? entry.label,
    counts: entry.counts,
    atLimit: entry.atLimit,
    frees: entry.frees,
    limitName: entry.limitName,
    whileOver: entry.whileOver(7),
    nounOne: entry.nouns.one,
    nounMany: entry.nouns.many,
    allowanceOne: entry.allowanceNouns.one,
    allowanceMany: entry.allowanceNouns.many,
  };
  for (const [field, text] of Object.entries(texts)) {
    check(`${key}: has ${field}`, text.trim().length > 0);
    check(`${key}: ${field} has no dash`, !DASH.test(text));
  }
}

// The wording each reader used to hold itself, now read from the catalog.
// Pinned, because a plan card or a downgrade warning that quietly changes
// is the drift this file exists to stop.
check("label with its period", limitLabel("maxCustomers", { qualified: true }) === "Active customers (last 30 days)");
check("usage panel names the window", PLAN_LIMIT_CATALOG.maxCustomers.usageLabel === "Customers who paid in the last 30 days");
check("label without a period", limitLabel("maxRouters", { qualified: true }) === "Routers");
check("plan card: one", allowanceText("maxLocations", 1) === "Up to 1 location");
check("plan card: unlimited", allowanceText("maxRouters", null) === "Unlimited routers");
check("plan card: unlimited customers", allowanceText("maxCustomers", null) === "Unlimited active customers");
check("plan card: customers", allowanceText("maxCustomers", 50) === "Up to 50 active customers (last 30 days)");
check("plan card: one customer", allowanceText("maxCustomers", 1) === "Up to 1 active customer (last 30 days)");
check("plan cards list locations, routers, customers", PLAN_CARD_LIMITS.join() === "maxLocations,maxRouters,maxCustomers");
{
  const bullets = planBullets({
    limits: { maxLocations: 3, maxRouters: null, maxCustomers: 50 },
    features: { customBranding: false, prioritySupport: false },
    featureList: ["Extra"],
  });
  check(
    "plan card bullets: limits first, from the catalog",
    bullets.join("|") === "Up to 3 locations|Unlimited routers|Up to 50 active customers (last 30 days)|Extra",
    bullets.join("|")
  );
}
{
  const breaches = describePlanDowngrade(
    { routers: 3, locations: 2, customers: 40 },
    { limits: { maxLocations: 1, maxRouters: 1, maxCustomers: 10, maxGeneratedVouchers: 0 } } as never
  );
  check("downgrade: one breach per limit over", breaches.length === 3);
  check(
    "downgrade: the warning is the catalog's while-over sentence",
    breaches.every((b) => b.consequence === PLAN_LIMIT_CATALOG[b.limit].whileOver(b.allowed))
  );
  check(
    "downgrade: customers wording unchanged",
    breaches.find((b) => b.limit === "maxCustomers")?.consequence ===
      "Customers you already have keep buying as normal. New customers won't be able to buy until fewer than 10 have bought in the last 30 days."
  );
}
check('emails say "customer limit"', PLAN_LIMIT_CATALOG.maxCustomers.limitName === "customer");
check(
  "only the customer limit stops sales",
  PLAN_LIMIT_KEYS.filter((k) => PLAN_LIMIT_CATALOG[k].stops === "sales").join() === "maxCustomers"
);

const cases: Array<[string, number, number | null, number | null, string]> = [
  ["null is unlimited", 500, null, 0.8, "unlimited"],
  ["zero allowed and none used is none", 0, 0, null, "none"],
  ["zero allowed but some used (credits) is over", 3, 0, null, "over"],
  ["below the warning", 39, 50, 0.8, "ok"],
  ["at the warning", 40, 50, 0.8, "approaching"],
  ["one below the limit", 49, 50, 0.8, "approaching"],
  ["at the limit", 50, 50, 0.8, "at"],
  ["over the limit after a downgrade", 55, 50, 0.8, "over"],
  ["no warning share never warns", 1, 2, null, "ok"],
  ["a limit of one at one is at", 1, 1, null, "at"],
];
for (const [name, used, allowed, warnAt, expected] of cases) {
  const actual = planUsageState(used, allowed, warnAt);
  check(name, actual === expected, `expected ${expected}, got ${actual}`);
}

// The panel colours by the same rule the emails send by.
for (let count = 0; count <= 60; count++) {
  const state = planUsageState(count, 50, PLAN_LIMIT_CATALOG.maxCustomers.warnAt);
  const level = customerLimitLevel(count, 50);
  const expected = state === "at" || state === "over" ? "reached" : state === "approaching" ? "approaching" : null;
  if (level !== expected) {
    check(`panel and email agree at ${count} of 50`, false, `${state} vs ${level}`);
    break;
  }
}
check("panel and email agree from 0 to 60 of 50", true);

console.log(failures === 0 ? `All ${passed} cases passed.` : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
