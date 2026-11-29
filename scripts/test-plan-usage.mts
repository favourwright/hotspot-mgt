/**
 * The plan limit catalog covers every limit a plan can set, and usage states
 * read the same way the limit emails do. No Firestore: the counts against a
 * real database are in test-customer-limit.mts.
 *
 * Run: npm run test:plan-usage
 */
import { BillingPlanLimitsSchema } from "../types/schemas";
import {
  PLAN_LIMIT_CATALOG,
  PLAN_LIMIT_KEYS,
  planUsageState,
} from "../lib/plan-limit-catalog";
import { customerLimitLevel } from "../lib/customer-limit-notice";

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
  for (const field of ["label", "counts", "atLimit", "frees"] as const) {
    check(`${key}: has ${field}`, entry[field].trim().length > 0);
    check(`${key}: ${field} has no dash`, !/[–—]/.test(entry[field]));
  }
}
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
