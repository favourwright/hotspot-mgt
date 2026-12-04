/**
 * Expiry enforcement end to end: PGlite (scripts/test-db.mts) for the
 * database, the simulated router (lib/router-simulator.ts) for the router.
 *
 *  - voucher-expiry closes a voucher out and, in the same tick, clamps its
 *    login and ends its open session, but leaves a login a renewal is still
 *    running on alone.
 *  - router-health records the router's clock, corrects an expiry stored an
 *    hour late, and ends a session the router's own sweeper clamped.
 *
 *   npm run test:expiry-enforcement
 */
import { startTestDb } from "./test-db.mjs";

delete process.env.MAILTRAP_API_TOKEN;
delete process.env.MAILTRAP_SENDER_EMAIL;
process.env.ROUTER_MODE = "simulated";
process.env.ROUTER_SIM_GMT_OFFSET = "+02:00";
await startTestDb();

const { eq } = await import("drizzle-orm");
const { db } = await import("../lib/db");
const { locations, routers, tenants, vouchers } = await import("../lib/db-schema");
const { runCronJob } = await import("../lib/cron-jobs");
const { simulateRouterRequest, simulatedRouterTable } = await import("../lib/router-simulator");

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failed++;
    console.error(`FAIL  ${name}${detail ? `: ${detail}` : ""}`);
  }
}

const IP = "10.20.0.9";
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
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
  createdAt: at(-90 * 24 * HOUR),
  nextBillingDate: null,
});
await db().insert(routers).values({
  id: "r1",
  tenantId: "t1",
  name: "Main",
  connectionMethod: "wireguard",
  routerIp: IP,
  wireguardTunnelIp: IP,
  routerUser: "api",
  routerPass: "pw",
  status: "online",
  // Last seen on Lagos time, so this tick sees the move to +2.
  clockOffsetMinutes: 60,
});
await db().insert(locations).values({ id: "loc1", tenantId: "t1", name: "Shop", routerId: "r1", active: true });

/** Puts a user (and optionally a session) on the simulated router. */
function onRouter(name: string, fields: Record<string, string>, session = false) {
  simulateRouterRequest(IP, "PUT", "/ip/hotspot/user", { name, password: "pw", profile: "Daily", ...fields });
  if (session) simulateRouterRequest(IP, "PUT", "/ip/hotspot/active", { user: name, address: "10.5.50.9" });
}
const user = (name: string) =>
  simulatedRouterTable(IP, "/ip/hotspot/user").find((u) => u.name === name);
const sessionsOf = (name: string) =>
  simulatedRouterTable(IP, "/ip/hotspot/active").filter((s) => s.user === name);

let n = 0;
async function voucher(values: Partial<typeof vouchers.$inferInsert>) {
  const id = `v${++n}`;
  await db().insert(vouchers).values({
    id,
    tenantId: "t1",
    userEmail: "buyer@example.com",
    planId: "p1",
    planName: "Day",
    locationId: "loc1",
    locationName: "Shop",
    username: `user${n}`,
    password: "pw",
    duration: "1d",
    status: "active",
    createdAt: at(-30 * HOUR),
    ...values,
  });
  return id;
}
const read = async (id: string) => (await db().select().from(vouchers).where(eq(vouchers.id, id)))[0];

/* --------------------------------------------- voucher-expiry enforces */
{
  const ended = await voucher({ username: "ENDED", expiresAt: at(-2 * MIN) });
  onRouter("ENDED", { comment: "2026-01-01 00:00:00" }, true);

  // Bought again on the same login: the old document closes out, the login stays.
  await voucher({ username: "RENEWED", expiresAt: at(-2 * MIN) });
  await voucher({ username: "RENEWED", expiresAt: at(20 * HOUR), createdAt: at(-MIN) });
  onRouter("RENEWED", { comment: "2026-01-01 00:00:00" }, true);

  const r = await runCronJob("voucher-expiry");
  check("voucher-expiry runs clean", r.ok, JSON.stringify(r.errors));
  check("the ended voucher is closed out", (await read(ended)).status === "expired");
  check("its login is clamped", user("ENDED")?.["limit-uptime"] === "1s", JSON.stringify(user("ENDED")));
  check("and its session ended", sessionsOf("ENDED").length === 0);
  check("a renewed login is not clamped", user("RENEWED")?.["limit-uptime"] === undefined);
  check("nor disconnected", sessionsOf("RENEWED").length === 1);
}

/* -------------------------------------------------- router-health heals */
{
  // Comment written by the router at +2; stored an hour late, as a UTC
  // read of a WAT comment left it.
  const real = new Date(Math.floor(at(5 * HOUR).getTime() / 1000) * 1000);
  const wall = new Date(real.getTime() + 2 * HOUR).toISOString();
  const comment = `${wall.slice(0, 10)} ${wall.slice(11, 19)}`;
  const late = await voucher({ username: "LATE", expiresAt: new Date(real.getTime() + HOUR) });
  onRouter("LATE", { comment });

  // Clamped by the router's sweeper, every voucher ended, still online.
  await voucher({ username: "LINGER", status: "expired", expiresAt: at(-3 * HOUR) });
  onRouter("LINGER", { comment: "2026-01-01 00:00:00", "limit-uptime": "1s" }, true);

  // Clamped on the router, but made by hand in Winbox: never ours to touch.
  onRouter("WINBOX", { comment: "2026-01-01 00:00:00", "limit-uptime": "1s" }, true);

  const r = await runCronJob("router-health");
  check("router-health runs clean", r.ok, JSON.stringify(r.errors));
  const [router] = await db().select().from(routers).where(eq(routers.id, "r1"));
  check("the router's offset is recorded", router.clockOffsetMinutes === 120, String(router.clockOffsetMinutes));
  check("its skew is small", Math.abs(router.clockSkewSeconds ?? 99) <= 2, String(router.clockSkewSeconds));
  check("a right clock records no problem", router.clockProblemSince === null);
  check(
    "the late expiry is corrected",
    (await read(late)).expiresAt?.getTime() === real.getTime(),
    `${(await read(late)).expiresAt?.toISOString()} vs ${real.toISOString()}`
  );
  check("the lingering session is ended", sessionsOf("LINGER").length === 0);
  check("the Winbox user's session is left alone", sessionsOf("WINBOX").length === 1);

  const again = await runCronJob("router-health");
  check("a second tick corrects nothing", again.summary.expiryCorrected === 0, JSON.stringify(again.summary));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
