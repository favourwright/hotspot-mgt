/**
 * Gives out customer-limit seats for the first time (docs/billing-and-payments.md, "Overflow billing").
 * Run before switching overflow billing to
 * "shadow" at /superadmin/config: until then nobody holds a seat, so every
 * active customer would read as beyond the limit.
 *
 * For each tenant on a plan with a customer limit: the customers active now,
 * earliest to join first, up to the limit, get `seatHeld: true`; the rest of
 * the active ones get false (`assignInitialSeats`, lib/overflow.ts). Inactive
 * customers are not touched: a seat only counts while its holder is active.
 * Tenants on an unlimited plan are skipped. The limit is the tenant's snapshotted
 * overflow terms if they have them, else the plan's, as the superadmin view reads it.
 *
 * A dry run unless given --apply, printing per tenant the limit, the active
 * count and what would change. Safe to repeat: a customer already as it should
 * be is not written. Also the phase's exit check: in shadow mode, seats taken
 * should match the active count wherever a tenant is within its limit.
 *
 * Reads and writes the Postgres named by --target (scripts/db-target.mts).
 *
 * Run: npm run seats:backfill -- --target production
 * Then: npm run seats:backfill -- --target production --apply
 */
import { loadScriptEnv } from "./load-env.mjs";
import { describeUrl, pointAtTarget, targetFromArgs } from "./db-target.mjs";

loadScriptEnv();
const url = pointAtTarget(targetFromArgs());

const { and, eq, gte, inArray } = await import("drizzle-orm");
const { db } = await import("../lib/db");
const { customers, tenants } = await import("../lib/db-schema");
const { getAllBillingPlans } = await import("../lib/billing-plans");
const { activeCustomerWindowStart } = await import("../lib/active-customers");
const { assignInitialSeats, parseOverflowTerms } = await import("../lib/overflow");

const apply = process.argv.includes("--apply");
const now = new Date();
console.log(`${apply ? "Writing" : "Reading"} ${describeUrl(url)}`);

let tenantsSeen = 0;
let tenantsCapped = 0;
let writes = 0;

const plans = new Map((await getAllBillingPlans()).map((p) => [p.id, p]));
const rows = await db().select({ id: tenants.id, slug: tenants.slug, planId: tenants.planId, overflow: tenants.overflow }).from(tenants);
for (const t of rows) {
  tenantsSeen += 1;
  const plan = t.planId ? plans.get(t.planId) : undefined;
  const planLimit = plan?.limits.maxCustomers ?? null;
  if (planLimit === null) continue;
  const limit = parseOverflowTerms(t.overflow)?.maxCustomers ?? planLimit;
  tenantsCapped += 1;

  const active = await db()
    .select({ uid: customers.uid, joinedAt: customers.joinedAt, seatHeld: customers.seatHeld })
    .from(customers)
    .where(and(eq(customers.tenantId, t.id), gte(customers.lastPurchaseAt, activeCustomerWindowStart(now))));
  const seated = assignInitialSeats(active.map((c) => ({ uid: c.uid, joinedAt: c.joinedAt })), limit);

  const changes = active.filter((c) => c.seatHeld !== seated.has(c.uid));
  const heldNow = active.filter((c) => c.seatHeld).length;
  console.log(
    `${String(t.slug ?? t.id).padEnd(28)} limit ${String(limit).padStart(5)}  active ${String(active.length).padStart(5)}  ` +
      `seated now ${String(heldNow).padStart(5)}  after ${String(seated.size).padStart(5)}  changes ${changes.length}`
  );

  if (!apply || changes.length === 0) continue;
  const grant = changes.filter((c) => seated.has(c.uid)).map((c) => c.uid);
  const revoke = changes.filter((c) => !seated.has(c.uid)).map((c) => c.uid);
  for (const [uids, seatHeld] of [[grant, true], [revoke, false]] as const) {
    for (let i = 0; i < uids.length; i += 500) {
      await db()
        .update(customers)
        .set({ seatHeld })
        .where(and(eq(customers.tenantId, t.id), inArray(customers.uid, uids.slice(i, i + 500))));
    }
  }
  writes += changes.length;
}

console.log(
  `\n${tenantsSeen} tenants, ${tenantsCapped} with a customer limit. ` +
    (apply ? `${writes} customers written.` : "Dry run: nothing written. Add --apply to write.")
);
process.exit(0);
