/**
 * Proves the version 2 expiry scripts against a real RouterOS, writing
 * nothing to it.
 *
 * The simulator cannot run RouterOS script, so this is the only check of
 * the parts that are RouterOS's own behaviour: what `gmt-offset` reads as
 * inside a script, and that the sweeper's UTC comparison gives the same
 * verdict the platform does. Everything runs through `/execute` and is
 * either a `:put` or a `:parse` (compile only, never run):
 *
 *  1. `gmt-offset` as a script sees it, which the tag depends on.
 *  2. Both new scripts compile on this RouterOS version.
 *  3. The sweeper's comparison, lifted verbatim from the generated source,
 *     on tagged and untagged comments either side of now, against
 *     `parseRouterExpiryComment` on the same strings.
 *
 *   npx tsx scripts/verify-router-expiry-scripts.mts --target production --router <routerId>
 *
 * Needs the router reachable from where it runs (the VPS, or a tunnel to
 * it). The router's login is read from the database and never printed.
 */
import { targetFromArgs, pointAtTarget } from "./db-target.mjs";

const target = targetFromArgs();
pointAtTarget(target);
const routerId = process.argv[process.argv.indexOf("--router") + 1];
const ipOverride = process.argv.includes("--ip") ? process.argv[process.argv.indexOf("--ip") + 1] : null;
if (!routerId || routerId.startsWith("--")) {
  console.error("Say which router: --router <routerId>");
  process.exit(1);
}

const { db } = await import("../lib/db");
const { routers } = await import("../lib/db-schema");
const { eq } = await import("drizzle-orm");
const { routerLogin } = await import("../lib/router-credentials");
const { offsetSnippet, profileExpiryScriptSource, profileLoginScriptSource } = await import("../lib/router-expiry-scripts");
const { parseRouterExpiryComment, routerExpiryComment, formatOffsetTag } = await import("../lib/hotspot-users");
const { clockFromFields } = await import("../lib/router-clock");

// Only the columns that exist before this version's migrations, so it runs
// ahead of the deploy it is meant to clear.
const [row] = await db()
  .select({
    name: routers.name,
    routerIp: routers.routerIp,
    wireguardTunnelIp: routers.wireguardTunnelIp,
    routerUser: routers.routerUser,
    routerPass: routers.routerPass,
    routerPassCiphertext: routers.routerPassCiphertext,
    routerPassKeyVersion: routers.routerPassKeyVersion,
  })
  .from(routers)
  .where(eq(routers.id, routerId));
if (!row) {
  console.error(`No router ${routerId}.`);
  process.exit(1);
}
const login = routerLogin(row);
const ip = ipOverride ?? (row.wireguardTunnelIp || row.routerIp);
const auth = "Basic " + Buffer.from(`${login.username}:${login.password}`).toString("base64");

/** Runs a read-only snippet and returns what it printed. */
async function run(script: string): Promise<string> {
  const res = await fetch(`http://${ip}/rest/execute`, {
    method: "POST",
    headers: { Authorization: auth, "Content-Type": "application/json" },
    body: JSON.stringify({ script, "as-string": true }),
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(body)}`);
  return String((body as { ret?: string }).ret ?? "");
}

/** RouterOS string literal. */
const lit = (v: string) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$")}"`;

let failed = 0;
function check(name: string, ok: boolean, detail: string) {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(58)} ${detail}`);
}

// Read directly rather than through lib/mikrotik, which refuses a loopback
// address and so a tunnel (`--ip 127.0.0.1:18080`).
async function get(path: string): Promise<unknown> {
  const res = await fetch(`http://${ip}/rest${path}`, {
    headers: { Authorization: auth },
    signal: AbortSignal.timeout(20000),
  });
  return res.ok ? res.json() : null;
}
const before = Date.now();
const [clockFields, ntpFields] = await Promise.all([get("/system/clock"), get("/system/ntp/client")]);
const clock = clockFields
  ? clockFromFields(
      clockFields as Record<string, string>,
      (ntpFields as Record<string, string> | null) ?? null,
      new Date((before + Date.now()) / 2)
    )
  : null;
if (!clock) {
  console.error("Could not read the router's clock.");
  process.exit(1);
}
console.log(`router ${row.name}: offset ${clock.offsetMinutes} min, skew ${clock.skewSeconds}s\n`);

// 1. The offset as a script reads it.
const off = (await run(":put [:tostr [/system clock get gmt-offset]]")).trim();
console.log(`info  gmt-offset as a script reads it: ${JSON.stringify(off)}`);
// What the scripts actually use: the seconds converted to +hh:mm, on this
// router's real value and on values it could report elsewhere.
const real = (await run(`${offsetSnippet("o")}\n:put $o`)).trim();
check("the scripts' offset conversion on this router", real === formatOffsetTag(clock.offsetMinutes), `${real} vs ${formatOffsetTag(clock.offsetMinutes)}`);
for (const [raw, want] of [
  ["3600", "+01:00"],
  ["0", "+00:00"],
  ["19800", "+05:30"],
  ["-18000", "-05:00"],
  ["4294949296", "-05:00"],
  ['"+02:00"', "+02:00"],
  ['"junk"', ""],
] as const) {
  const got = (await run(`${offsetSnippet("o", raw)}\n:put ("[" . $o . "]")`)).trim();
  check(`offset conversion of ${raw}`, got === `[${want}]`, got);
}
const hm = (await run(':put [:totime ("02:00" . ":00")]')).trim();
check(":totime of hh:mm:00 is hours", hm === "02:00:00" || hm === "2h", JSON.stringify(hm));

// 2. Both scripts compile.
for (const [name, src] of [
  ["on-login compiles", profileLoginScriptSource("1d")],
  ["sweeper compiles", profileExpiryScriptSource("Daily")],
] as const) {
  const out = await run(`:do { :local f [:parse ${lit(src)}]; :put "ok" } on-error={ :put "error" }`);
  check(name, out.trim() === "ok", JSON.stringify(out.trim()));
}

// 2b. The settings the platform writes to repair a router compile here too:
// `:parse` checks every argument name without running anything. REST takes
// the same names (lib/mikrotik.ts: pinRouterTimeZone, setRouterClock,
// enableRouterNtp, setHotspotUserComment).
const { routerClockFields } = await import("../lib/router-clock");
const fields = routerClockFields(new Date(), clock.offsetMinutes, clock.isoDates);
for (const [name, command] of [
  ["timezone pin compiles", "/system clock set time-zone-autodetect=no time-zone-name=Africa/Lagos"],
  ["clock correction compiles", `/system clock set date=${fields.date} time=${fields.time}`],
  ["NTP enable compiles", "/system ntp client set enabled=yes servers=time.google.com,pool.ntp.org"],
  ["comment tag compiles", '/ip hotspot user set comment="2026-12-05 19:21:32+01:00" [find where name="no-such-user"]'],
] as const) {
  const out = await run(`:do { :local f [:parse ${lit(command)}]; :put "ok" } on-error={ :put "error" }`);
  check(name, out.trim() === "ok", JSON.stringify(out.trim()));
}

// 3. The sweeper's verdict, from its own source, on comments either side of now.
const sweeper = profileExpiryScriptSource("Daily");
const header = sweeper.slice(0, sweeper.indexOf(":foreach"));
// The comparison only: from the first line that reads the comment to the
// line before the clamp. Refuses to run if either marker moved or anything
// that writes slipped in, because this executes on a live router.
const coreStart = sweeper.indexOf(":local len");
const coreEnd = sweeper.indexOf(":if ($b > $a");
const core = coreStart >= 0 && coreEnd > coreStart ? sweeper.slice(coreStart, coreEnd) : "";
if (!core || /\b(set|add|remove|disable|enable)\b/.test(core.replace(/:set /g, ""))) {
  console.error("Could not lift a read-only comparison out of the sweeper; not running it.");
  process.exit(1);
}
const verdictCondition = sweeper.slice(coreEnd + ":if (".length, sweeper.indexOf(") do={", coreEnd));

const now = new Date();
const at = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
const cases: Array<[string, string]> = [
  ["untagged, an hour ago", routerExpiryComment(at(-60), clock.offsetMinutes)],
  ["untagged, in an hour", routerExpiryComment(at(60), clock.offsetMinutes)],
  ["tagged in its offset, 10 minutes ago", routerExpiryComment(at(-10), clock.offsetMinutes, true)],
  ["tagged in its offset, in 10 minutes", routerExpiryComment(at(10), clock.offsetMinutes, true)],
  ["tagged an hour east, 10 minutes ago", routerExpiryComment(at(-10), clock.offsetMinutes + 60, true)],
  ["tagged an hour east, in 10 minutes", routerExpiryComment(at(10), clock.offsetMinutes + 60, true)],
  ["tagged five hours west, 10 minutes ago", routerExpiryComment(at(-10), clock.offsetMinutes - 300, true)],
  ["tagged five hours west, in 10 minutes", routerExpiryComment(at(10), clock.offsetMinutes - 300, true)],
];
for (const [name, comment] of cases) {
  const script = `${header}:local comment ${lit(comment)}\n${core}:if (${verdictCondition}) do={ :put "expired" } else={ :put "running" }`;
  const verdict = (await run(script)).trim();
  const ours = (parseRouterExpiryComment(comment, clock.offsetMinutes)?.getTime() ?? 0) < Date.now() ? "expired" : "running";
  check(`${name}`, verdict === ours, `${comment} router=${verdict} platform=${ours}`);
}

console.log(failed ? `\n${failed} failed.` : "\nAll checks passed. Nothing was written to the router.");
process.exit(failed ? 1 : 0);
