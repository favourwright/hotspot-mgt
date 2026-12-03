/**
 * The scheduled jobs' database half against a real database: which rows each
 * job picks up, what it stamps, and that a second run does not repeat the
 * first. Router calls and emails are out of reach here (no routers are
 * seeded, and with no Mailtrap token nothing is sent). Runs on PGlite
 * (scripts/test-db.mts).
 *
 *   npm run test:cron-jobs
 */
import { startTestDb } from "./test-db.mjs";

delete process.env.MAILTRAP_API_TOKEN;
delete process.env.MAILTRAP_SENDER_EMAIL;
delete process.env.KNOMAD_PAY_URL;
delete process.env.KNOMAD_PAY_API_KEY;
await startTestDb();

const { eq } = await import("drizzle-orm");
const { db } = await import("../lib/db");
const { cronState, feeWaivers, hookLinkStates, payments, tenants, vouchers } = await import("../lib/db-schema");
const { runCronJob } = await import("../lib/cron-jobs");

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed++;
  else {
    failed++;
    console.error(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
  }
}

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const now = Date.now();
const at = (offset: number) => new Date(now + offset);

await db().insert(tenants).values({
  id: "t1",
  slug: "t1",
  businessName: "T One",
  ownerUid: "t1-owner",
  ownerEmail: "owner@example.com",
  planId: "",
  planName: "Free",
  status: "active",
  platformFeePercent: 0,
  monthlyFee: 0,
  createdAt: at(-90 * DAY),
  nextBillingDate: null,
});

let n = 0;
async function voucher(values: Partial<typeof vouchers.$inferInsert>) {
  const id = `v${++n}`;
  await db().insert(vouchers).values({
    id,
    tenantId: "t1",
    userEmail: "buyer@example.com",
    planId: "p1",
    planName: "Day",
    locationId: "",
    locationName: "Shop",
    username: `user${n}`,
    password: "pw",
    duration: "1d",
    status: "active",
    createdAt: at(-30 * DAY),
    ...values,
  });
  return id;
}
const read = async (id: string) => (await db().select().from(vouchers).where(eq(vouchers.id, id)))[0];

/* ------------------------------------------------------- voucher-expiry */
{
  const soon = await voucher({ expiresAt: at(30 * MIN) });
  const told = await voucher({ expiresAt: at(30 * MIN), expiryNotifiedAt: at(-5 * MIN) });
  const later = await voucher({ expiresAt: at(3 * 60 * MIN) });
  const stale = await voucher({ expiresAt: at(-MIN) });

  const r = await runCronJob("voucher-expiry");
  check("voucher-expiry runs clean", r.ok, JSON.stringify(r.errors));
  check("only the one not yet told is notified", r.summary.notified === 1, JSON.stringify(r.summary));
  check("and is stamped", (await read(soon)).expiryNotifiedAt !== null);
  check("one already told keeps its first stamp", (await read(told)).expiryNotifiedAt!.getTime() === at(-5 * MIN).getTime());
  check("one outside the hour is left alone", (await read(later)).expiryNotifiedAt === null);
  const s = await read(stale);
  check("a voucher past its time is closed out", s.status === "expired" && s.expiredAt !== null, JSON.stringify(s));
  check("and counted", r.summary.expired === 1, JSON.stringify(r.summary));

  const again = await runCronJob("voucher-expiry");
  check("a second run notifies nobody", again.summary.notified === 0 && again.summary.expired === 0, JSON.stringify(again.summary));
}

/* ----------------------------------------------------- payment-reconcile */
{
  const link = (state: string, deleteAt: Date) => ({
    state,
    tenantId: "t1",
    hookId: "h1",
    uid: "u1",
    returnTo: "/",
    expiresAt: deleteAt,
    createdAt: at(-DAY),
    deleteAt,
  });
  await db().insert(hookLinkStates).values([link("old", at(-MIN)), link("new", at(DAY))] as typeof hookLinkStates.$inferInsert[]);
  const r = await runCronJob("payment-reconcile");
  check("payment-reconcile runs clean", r.ok, JSON.stringify(r.errors));
  check("one expired ledger row purged", r.summary.ledgersPurged === 1, JSON.stringify(r.summary));
  const left = await db().select().from(hookLinkStates);
  check("the live one stays", left.length === 1 && left[0].state === "new");
}

/* ----------------------------------------------------------- sales-digest */
{
  const { startOfTodayInDisplayZone } = await import("../lib/utils");
  const yesterday = new Date(startOfTodayInDisplayZone().getTime() - 12 * 60 * MIN);
  const sale = (id: string, status: string, createdAt: Date) => ({
    id,
    tenantId: "t1",
    userId: "u1",
    userEmail: "buyer@example.com",
    planId: "p1",
    planName: "Day",
    locationId: "l1",
    locationName: "Shop",
    amount: 50000,
    reference: id,
    status,
    tenantShareKobo: 49000,
    platformShareKobo: 1000,
    createdAt,
  });
  await db().insert(payments).values([
    sale("p-ok", "success", yesterday),
    sale("p-failed", "failed", yesterday),
    sale("p-today", "success", new Date()),
  ] as typeof payments.$inferInsert[]);
  const r = await runCronJob("sales-digest");
  check("sales-digest counts only yesterday's successful sales", r.summary.platformVouchers === 1, JSON.stringify(r.summary));
  check("for one tenant", r.summary.tenantsWithSales === 1, JSON.stringify(r.summary));
}

/* ----------------------------------------------------------- plan-fee-due */
{
  const waiver = (id: string, endsAt: Date | null, revokedAt: Date | null = null) => ({
    id,
    tenantId: "t1",
    startsAt: at(-30 * DAY),
    endsAt,
    source: "admin",
    revokedAt,
  });
  await db().insert(feeWaivers).values([
    waiver("w-soon", at(2 * DAY)),
    waiver("w-revoked", at(2 * DAY), at(-DAY)),
    waiver("w-open", null),
    waiver("w-far", at(60 * DAY)),
  ]);
  const r = await runCronJob("plan-fee-due");
  check("plan-fee-due runs clean", r.ok, JSON.stringify(r.errors));
  const w = async (id: string) => (await db().select().from(feeWaivers).where(eq(feeWaivers.id, id)))[0];
  const soon = await w("w-soon");
  check("a waiver ending soon is stamped", soon.endingNotifiedAt !== null);
  check("a revoked one is not", (await w("w-revoked")).endingNotifiedAt === null);
  check("nor one with no end", (await w("w-open")).endingNotifiedAt === null);
  check("nor one far off", (await w("w-far")).endingNotifiedAt === null);
  await runCronJob("plan-fee-due");
  check("a second run keeps the first stamp", (await w("w-soon")).endingNotifiedAt!.getTime() === soon.endingNotifiedAt!.getTime());
  const t = (await db().select().from(tenants).where(eq(tenants.id, "t1")))[0];
  check("a free tenant is never stamped as locked", t.planFeeLockNotifiedAt === null);
}

/* ----------------------------------------------------------- voucher-reap */
{
  // No location, so nothing to delete from: settled, and the cursor moves past it.
  const old = await voucher({ status: "expired", expiresAt: at(-20 * DAY) });
  await voucher({ status: "expired", expiresAt: at(-3 * DAY) });
  const r = await runCronJob("voucher-reap");
  check("voucher-reap runs clean", r.ok, JSON.stringify(r.errors));
  check("only the voucher past the grace is scanned", r.summary.scanned === 1, JSON.stringify(r.summary));
  const [state] = await db().select().from(cronState).where(eq(cronState.id, "voucher-reap"));
  check("the cursor is at its expiry", state?.expiresAt?.getTime() === (await read(old)).expiresAt!.getTime(), JSON.stringify(state));

  // A retry carried over from Firestore, as the copy brings it: path form, date as a string.
  await db()
    .update(cronState)
    .set({ data: { retry: [{ path: `tenants/t1/vouchers/${old}`, attempts: 2, firstFailedAt: at(-2 * DAY).toISOString() }] } })
    .where(eq(cronState.id, "voucher-reap"));
  const again = await runCronJob("voucher-reap");
  check("the retry is read back and settled", again.summary.retried === 1 && again.summary.retryPending === 0, JSON.stringify(again.summary));
  check("and nothing new is scanned", again.summary.scanned === 0, JSON.stringify(again.summary));
}

/* ---------------------------------------------- router-health, no routers */
{
  const r = await runCronJob("router-health");
  check("router-health with no routers runs clean", r.ok, JSON.stringify(r.errors));
}

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
