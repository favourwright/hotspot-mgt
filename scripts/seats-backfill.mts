/**
 * Gives out customer-limit seats for the first time (overflow billing, phase 2
 * of docs/plans/overflow-billing.md). Run before switching overflow billing to
 * "shadow" at /superadmin/config: until then nobody holds a seat, so every
 * active customer would read as beyond the limit.
 *
 * For each tenant on a plan with a customer limit: the customers active now,
 * earliest to join first, up to the limit, get `seatHeld: true`; the rest of
 * the active ones get false (`assignInitialSeats`, lib/overflow.ts). Inactive
 * customers are not touched: a seat only counts while its holder is active.
 * Tenants on an unlimited plan are skipped.
 *
 * A dry run unless given --apply, printing per tenant the limit, the active
 * count and what would change. Safe to repeat: a customer already as it should
 * be is not written. Also the phase's exit check: in shadow mode, seats taken
 * should match the active count wherever a tenant is within its limit.
 *
 * Uses .env.production, so this reads and writes the live project.
 *
 * Run: npm run seats:backfill
 * Then: npm run seats:backfill -- --apply
 */
import { loadScriptEnv } from "./load-env.mjs";

loadScriptEnv();

const { adminDb } = await import("../lib/firebase-admin");
const { COLLECTIONS, TENANT_COLLECTIONS } = await import("../lib/firebase-collections");
const { activeCustomerWindowStart } = await import("../lib/active-customers");
const { assignInitialSeats } = await import("../lib/overflow");

const apply = process.argv.includes("--apply");
const now = new Date();
const toDate = (v: unknown): Date | null =>
  v && typeof (v as { toDate?: unknown }).toDate === "function" ? (v as { toDate(): Date }).toDate() : null;

let tenantsSeen = 0;
let tenantsCapped = 0;
let writes = 0;

const tenants = await adminDb.collection(COLLECTIONS.TENANTS).get();
for (const tenant of tenants.docs) {
  tenantsSeen += 1;
  const t = tenant.data();
  const plan = t.planId ? (await adminDb.collection(COLLECTIONS.BILLING_PLANS).doc(t.planId).get()).data() : undefined;
  const limit: number | null = plan?.limits?.maxCustomers ?? null;
  if (limit === null) continue;
  tenantsCapped += 1;

  const active = await adminDb
    .collection(TENANT_COLLECTIONS.customers(tenant.id))
    .where("lastPurchaseAt", ">=", activeCustomerWindowStart(now))
    .get();
  const seated = assignInitialSeats(
    active.docs.map((d) => ({ uid: d.id, joinedAt: toDate(d.data().joinedAt) })),
    limit
  );

  const changes = active.docs.filter((d) => (d.data().seatHeld === true) !== seated.has(d.id));
  const heldNow = active.docs.filter((d) => d.data().seatHeld === true).length;
  console.log(
    `${String(t.slug ?? tenant.id).padEnd(28)} limit ${String(limit).padStart(5)}  active ${String(active.size).padStart(5)}  ` +
      `seated now ${String(heldNow).padStart(5)}  after ${String(seated.size).padStart(5)}  changes ${changes.length}`
  );

  if (!apply || changes.length === 0) continue;
  for (let i = 0; i < changes.length; i += 400) {
    const batch = adminDb.batch();
    for (const d of changes.slice(i, i + 400)) batch.update(d.ref, { seatHeld: seated.has(d.id) });
    await batch.commit();
    writes += Math.min(400, changes.length - i);
  }
}

console.log(
  `\n${tenantsSeen} tenants, ${tenantsCapped} with a customer limit. ` +
    (apply ? `${writes} customers written.` : "Dry run: nothing written. Add -- --apply to write.")
);
process.exit(0);
