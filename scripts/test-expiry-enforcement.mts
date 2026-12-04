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
const { isCurrentProfileExpiryScript, isCurrentProfileLoginScript, loginScriptV1 } = await import(
  "../lib/router-expiry-scripts"
);
const { parseRouterExpiryComment } = await import("../lib/hotspot-users");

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

  // An active voucher whose login the router has ended while ours says it
  // has hours left: a real disagreement, so it counts.
  await voucher({ username: "CUTSHORT", expiresAt: at(3 * HOUR) });
  onRouter("CUTSHORT", { comment: "2026-01-01 00:00:00", "limit-uptime": "1s" });
  await runCronJob("router-health");
  const [counted] = await db().select().from(routers).where(eq(routers.id, "r1"));
  check("the attention count is stored", counted.attentionCount === 1, String(counted.attentionCount));
  check("with when it started", counted.attentionSince !== null);
  check("and no alert yet", counted.attentionAlertedAt === null);
}

/* ------------------------------------------ rollout of the v2 scripts */
{
  const IP2 = "10.20.0.10";
  await db().insert(routers).values({
    id: "r2",
    tenantId: "t1",
    name: "Second",
    connectionMethod: "wireguard",
    routerIp: IP2,
    wireguardTunnelIp: IP2,
    routerUser: "api",
    routerPass: "pw",
    status: "online",
  });
  // On Africa/Blantyre by autodetect, as gex was.
  simulateRouterRequest(IP2, "POST", "/system/clock/set", {
    "time-zone-autodetect": "true",
    "time-zone-name": "Africa/Blantyre",
    "gmt-offset": "+02:00",
  });
  simulateRouterRequest(IP2, "PUT", "/ip/hotspot/user/profile", { name: "Daily", "on-login": loginScriptV1("1d") });
  simulateRouterRequest(IP2, "PUT", "/ip/hotspot/user/profile", { name: "Theirs", "on-login": ':log info "mine"' });

  const later = new Date(now + 3 * HOUR + 2 * HOUR).toISOString();
  const runningComment = `${later.slice(0, 10)} ${later.slice(11, 19)}`;
  simulateRouterRequest(IP2, "PUT", "/ip/hotspot/user", { name: "RUN", password: "pw", profile: "Daily", comment: runningComment });
  simulateRouterRequest(IP2, "PUT", "/ip/hotspot/user", { name: "NEW", password: "pw", profile: "Daily", comment: "vc" });

  const users2 = () => simulatedRouterTable(IP2, "/ip/hotspot/user");
  const r = await runCronJob("router-health");
  check("router-health runs clean with a rollout", r.ok, JSON.stringify(r.errors));

  const profile = simulatedRouterTable(IP2, "/ip/hotspot/user/profile").find((p) => p.name === "Daily");
  check("our profile gets the new on-login", isCurrentProfileLoginScript(String(profile?.["on-login"])));
  const sweeper = simulatedRouterTable(IP2, "/system/script").find((x) => x.name === "vc-check-daily");
  check("and the new sweeper", isCurrentProfileExpiryScript("Daily", String(sweeper?.source)));
  const theirs = simulatedRouterTable(IP2, "/ip/hotspot/user/profile").find((p) => p.name === "Theirs");
  check("a tenant's own on-login is left alone", theirs?.["on-login"] === ':log info "mine"');
  // Autodetect chose +2 and the platform is on +1: nobody can tell which
  // zone this was written in, so it is read the way that gives the customer
  // longer. On gex that is the hour the restart took away, given back.
  check(
    "the running expiry is tagged in the customer's favour",
    users2().find((u) => u.name === "RUN")?.comment === `${runningComment}+01:00`,
    String(users2().find((u) => u.name === "RUN")?.comment)
  );
  check("an unstarted one is not", users2().find((u) => u.name === "NEW")?.comment === "vc");

  const [row] = await db().select().from(routers).where(eq(routers.id, "r2"));
  check("the router is marked upgraded", row.expiryScriptsVersion === 2, String(row.expiryScriptsVersion));
  const clock = (simulateRouterRequest(IP2, "GET", "/system/clock") as { data: Record<string, string> }).data;
  check("autodetect is off", clock["time-zone-autodetect"] === "no", JSON.stringify(clock));
  check("on the platform's zone", clock["time-zone-name"] === "Africa/Lagos");
  check("the zone we set is not reported as a change", row.clockOffsetMinutes === null, String(row.clockOffsetMinutes));
  check(
    "which is an hour later than the wrong zone would have ended it",
    (parseRouterExpiryComment(String(users2().find((u) => u.name === "RUN")?.comment), 60)?.getTime() ?? 0) -
      (parseRouterExpiryComment(runningComment, 120)?.getTime() ?? 0) ===
      HOUR
  );

  // A reset turns autodetect back on: put right again on the next tick, and
  // the owner is not told, because nothing tagged moves.
  simulateRouterRequest(IP2, "POST", "/system/clock/set", {
    "time-zone-autodetect": "true",
    "time-zone-name": "Africa/Blantyre",
    "gmt-offset": "+02:00",
  });
  await runCronJob("router-health");
  const again = (simulateRouterRequest(IP2, "GET", "/system/clock") as { data: Record<string, string> }).data;
  check("autodetect switched back on is switched off again", again["time-zone-autodetect"] === "no", JSON.stringify(again));
  const [after] = await db().select().from(routers).where(eq(routers.id, "r2"));
  check("and recorded on the platform's offset", after.clockOffsetMinutes === 60, String(after.clockOffsetMinutes));
}

/* ------------------------------------------- a wrong clock is corrected */
{
  const IP5 = "10.20.0.13";
  await db().insert(routers).values({
    id: "r5",
    tenantId: "t1",
    name: "Drifted",
    connectionMethod: "wireguard",
    routerIp: IP5,
    wireguardTunnelIp: IP5,
    routerUser: "api",
    routerPass: "pw",
    status: "online",
  });
  // Three hours fast, as after a power cut with a flat clock battery.
  simulateRouterRequest(IP5, "POST", "/system/clock/set", { "gmt-offset": "+01:00", "skew-seconds": "10800" });
  await runCronJob("router-health");
  const [row] = await db().select().from(routers).where(eq(routers.id, "r5"));
  check("a clock three hours out is set right", Math.abs(row.clockSkewSeconds ?? 999) <= 2, String(row.clockSkewSeconds));
  check("so there is no problem to tell anyone about", row.clockProblemSince === null);
}

/* --------------------- no zone change while a foreign expiry is untagged */
{
  const IP3 = "10.20.0.11";
  await db().insert(routers).values({
    id: "r3",
    tenantId: "t1",
    name: "Third",
    connectionMethod: "wireguard",
    routerIp: IP3,
    wireguardTunnelIp: IP3,
    routerUser: "api",
    routerPass: "pw",
    status: "online",
  });
  simulateRouterRequest(IP3, "POST", "/system/clock/set", { "time-zone-autodetect": "true", "gmt-offset": "+02:00" });
  simulateRouterRequest(IP3, "PUT", "/ip/hotspot/user/profile", { name: "Theirs", "on-login": ':log info "mine"' });
  const later = new Date(now + 5 * HOUR).toISOString();
  simulateRouterRequest(IP3, "PUT", "/ip/hotspot/user", {
    name: "MIKHMON",
    password: "pw",
    profile: "Theirs",
    comment: `${later.slice(0, 10)} ${later.slice(11, 19)}`,
  });

  await runCronJob("router-health");
  const clock = (simulateRouterRequest(IP3, "GET", "/system/clock") as { data: Record<string, string> }).data;
  check(
    "a tenant's own expiry is moved later by pinning, so the zone is pinned",
    clock["time-zone-autodetect"] === "no",
    JSON.stringify(clock)
  );
}

/* ---------- but not when pinning would bring a tenant's own expiry forward */
{
  const IP4 = "10.20.0.12";
  await db().insert(routers).values({
    id: "r4",
    tenantId: "t1",
    name: "Fourth",
    connectionMethod: "wireguard",
    routerIp: IP4,
    wireguardTunnelIp: IP4,
    routerUser: "api",
    routerPass: "pw",
    status: "online",
  });
  // Autodetect chose UTC, west of the platform's zone.
  simulateRouterRequest(IP4, "POST", "/system/clock/set", { "time-zone-autodetect": "true", "gmt-offset": "+00:00" });
  simulateRouterRequest(IP4, "PUT", "/ip/hotspot/user/profile", { name: "Theirs", "on-login": ':log info "mine"' });
  const later = new Date(now + 5 * HOUR).toISOString();
  simulateRouterRequest(IP4, "PUT", "/ip/hotspot/user", {
    name: "MIKHMON",
    password: "pw",
    profile: "Theirs",
    comment: `${later.slice(0, 10)} ${later.slice(11, 19)}`,
  });

  await runCronJob("router-health");
  const clock = (simulateRouterRequest(IP4, "GET", "/system/clock") as { data: Record<string, string> }).data;
  check("the zone is left alone", clock["time-zone-autodetect"] === "true", JSON.stringify(clock));
}

/* ------ gex, 2026-12-04: the first tick after deploy must not cut anyone */
{
  // Lagos plans, on a router autodetect had moved to +2. Router-health
  // corrects stored expiries from the router's comments before its rollout
  // repairs the zone; read at +2 they are an hour early, and voucher-expiry
  // then closed out a plan with 15 minutes left. Read in the customer's
  // favour, nothing moves.
  const IP6 = "10.20.0.14";
  await db().insert(routers).values({
    id: "r6",
    tenantId: "t1",
    name: "Gex",
    connectionMethod: "wireguard",
    routerIp: IP6,
    wireguardTunnelIp: IP6,
    routerUser: "api",
    routerPass: "pw",
    status: "online",
  });
  await db().insert(locations).values({ id: "loc6", tenantId: "t1", name: "Gex", routerId: "r6", active: true });
  simulateRouterRequest(IP6, "POST", "/system/clock/set", {
    "time-zone-autodetect": "true",
    "time-zone-name": "Africa/Blantyre",
    "gmt-offset": "+02:00",
  });
  simulateRouterRequest(IP6, "PUT", "/ip/hotspot/user/profile", { name: "Daily", "on-login": loginScriptV1("1d") });
  const realEnd = new Date(Math.floor((now + 30 * MIN) / 1000) * 1000);
  const lagosWall = new Date(realEnd.getTime() + HOUR).toISOString();
  simulateRouterRequest(IP6, "PUT", "/ip/hotspot/user", {
    name: "GPZ",
    password: "pw",
    profile: "Daily",
    comment: `${lagosWall.slice(0, 10)} ${lagosWall.slice(11, 19)}`,
  });
  simulateRouterRequest(IP6, "PUT", "/ip/hotspot/active", { user: "GPZ", address: "10.5.50.20" });
  const id = await voucher({ username: "GPZ", locationId: "loc6", locationName: "Gex", expiresAt: realEnd });

  await runCronJob("router-health");
  await runCronJob("voucher-expiry");
  const v = await read(id);
  check("a plan with 30 minutes left is still active after the first tick", v.status === "active", v.status);
  check("and its end time did not move", v.expiresAt?.getTime() === realEnd.getTime(), String(v.expiresAt?.toISOString()));
  const u6 = simulatedRouterTable(IP6, "/ip/hotspot/user").find((x) => x.name === "GPZ");
  check("nor was it clamped", u6?.["limit-uptime"] !== "1s", String(u6?.["limit-uptime"]));
  check(
    "nor its session ended",
    simulatedRouterTable(IP6, "/ip/hotspot/active").some((x) => x.user === "GPZ")
  );
  check("and its comment carries the Lagos offset", String(u6?.comment).endsWith("+01:00"), String(u6?.comment));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
