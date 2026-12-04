/**
 * Router clocks, timezone offsets, and keeping expiry in step.
 *
 * Built from what gex's router actually reported on 2026-12-04: a Lagos
 * router whose timezone autodetect moved it to Africa/Blantyre (UTC+2),
 * read by a server in UTC. Every case here is one of the ways that put the
 * platform and the router an hour or two apart.
 *
 * Run: npm run test:router-clock
 */
import {
  clockFromFields,
  clockIsWrong,
  parseGmtOffset,
  routerClockInstant,
} from "../lib/router-clock";
import {
  buildRow,
  formatRouterExpiryComment,
  parseRouterExpiryComment,
  routerExpiryComment,
  routerExpiryCommentStyle,
  splitOffsetTag,
} from "../lib/hotspot-users";
import {
  isCurrentProfileLoginScript,
  isOurProfileLoginScript,
  loginScriptV1,
  profileExpiryScriptSource,
  profileLoginScriptSource,
} from "../lib/router-expiry-scripts";
import { commentsToTag, loginScriptDuration, tagOffsetFor } from "../lib/expiry-scripts-rollout";
import { routerClockFields, zoneOffsetMinutes } from "../lib/router-clock";
import { attentionTransition } from "../lib/router-attention";
import {
  expiryCorrections,
  looksLikeZoneMistake,
  sessionsToEnd,
} from "../lib/expiry-enforcement";
import type { HotspotUser } from "../lib/mikrotik";
import type { Voucher } from "../types/schemas";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let failed = 0;
let total = 0;

function check(name: string, got: unknown, want: unknown) {
  total += 1;
  const ok = String(got) === String(want);
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(64)} ${got}`);
  if (!ok) console.log(`      wanted: ${want}`);
}

const iso = (d: Date | null) => (d ? d.toISOString() : "null");

console.log("Reading the router's clock\n");

check("+02:00", parseGmtOffset("+02:00"), 120);
check("+01:00", parseGmtOffset("+01:00"), 60);
check("-03:30", parseGmtOffset("-03:30"), -210);
check("+0545 without a colon", parseGmtOffset("+0545"), 345);
check("nonsense is null", parseGmtOffset("Africa/Lagos"), null);
check("missing is null", parseGmtOffset(undefined), null);

check(
  "RouterOS 7.10+ date, +2",
  iso(routerClockInstant("2026-12-04", "20:22:11", 120)),
  "2026-12-04T18:22:11.000Z"
);
check(
  "pre-7.10 date, +1",
  iso(routerClockInstant("dec/04/2026", "19:22:11", 60)),
  "2026-12-04T18:22:11.000Z"
);

// gex, exactly as read: synced, +2, about a second behind us.
const gex = clockFromFields(
  {
    date: "2026-12-04",
    time: "20:22:11",
    "gmt-offset": "+02:00",
    "time-zone-name": "Africa/Blantyre",
    "time-zone-autodetect": "true",
  },
  { enabled: "true", status: "synchronized" },
  new Date("2026-12-04T18:22:10.459Z")
);
check("gex: offset", gex?.offsetMinutes, 120);
check("gex: skew is about a second", gex?.skewSeconds, 1);
check("gex: autodetect seen", gex?.zoneAutodetect, true);
check("gex: synced", gex?.ntpSynced, true);
check("gex: a right clock is not wrong", clockIsWrong(gex), false);

const fast = clockFromFields(
  { date: "2026-12-04", time: "21:30:00", "gmt-offset": "+01:00" },
  null,
  new Date("2026-12-04T18:22:00.000Z")
);
check("a clock 2h8m fast is wrong", clockIsWrong(fast), true);
check("four minutes out is fine", clockIsWrong({ skewSeconds: 240 }), false);
check("no reading is not a wrong clock", clockIsWrong(null), false);
check("no offset, no clock", clockFromFields({ date: "2026-12-04", time: "1:00:00" }, null, new Date()), null);

console.log("\nComments in the router's own time\n");

// 8L1HUR7I: bought 15:02 UTC on 2026-12-03, first login a minute later on a
// WAT router, which wrote 24 hours on.
check(
  "8L1HUR7I read at +1 is 15:03 UTC",
  iso(parseRouterExpiryComment("2026-12-04 16:03:07", 60)),
  "2026-12-04T15:03:07.000Z"
);
check(
  "the same comment read at +2 is an hour earlier",
  iso(parseRouterExpiryComment("2026-12-04 16:03:07", 120)),
  "2026-12-04T14:03:07.000Z"
);
check(
  "RouterOS 6 style at +1",
  iso(parseRouterExpiryComment("dec/04/2026 16:03:07", 60)),
  "2026-12-04T15:03:07.000Z"
);
check(
  "expires: token is the end of that day on the router",
  iso(parseRouterExpiryComment("paid expires:2026-12-04 by hand", 60)),
  "2026-12-04T22:59:59.999Z"
);
check("31 February is still refused", parseRouterExpiryComment("2026-02-31 10:00:00", 60), null);
check("vc is still not a date", parseRouterExpiryComment("vc", 60), null);

const instant = new Date("2026-12-05T17:53:01.000Z");
check("written for a +2 router", routerExpiryComment(instant, 120), "2026-12-05 19:53:01");
check("written for a +1 router", routerExpiryComment(instant, 60), "2026-12-05 18:53:01");
check(
  "a round trip at +2 is exact",
  iso(parseRouterExpiryComment(routerExpiryComment(instant, 120), 120)),
  instant.toISOString()
);
check(
  "renewal keeps the RouterOS 6 style",
  formatRouterExpiryComment(instant, "dec/01/2026 09:00:00", 60),
  "dec/05/2026 18:53:01"
);
check(
  "renewal splices into an expires: token",
  formatRouterExpiryComment(instant, "x expires:2026-12-01 y", 60),
  "x expires:2026-12-05 y"
);
check(
  "midnight rolls the date over on the router",
  routerExpiryComment(new Date("2026-12-31T23:30:00.000Z"), 60),
  "2027-01-01 00:30:00"
);

console.log("\nCorrecting stored expiries\n");

check("exactly an hour is a zone mistake", looksLikeZoneMistake(HOUR), true);
check("two hours, either way", looksLikeZoneMistake(-2 * HOUR), true);
check("half an hour (India)", looksLikeZoneMistake(5.5 * HOUR - 5 * HOUR), true);
check("an hour and a few seconds", looksLikeZoneMistake(HOUR + 40_000), true);
check("seconds apart is the same expiry", looksLikeZoneMistake(40_000), false);
check("37 minutes is something else", looksLikeZoneMistake(37 * MINUTE), false);
check("a whole day is something else", looksLikeZoneMistake(24 * HOUR), false);

const loc = new Set(["loc-a"]);
const stored = (over: { id: string; expiresAt: Date | null; locationId?: string }) => ({
  username: over.id,
  locationId: "loc-a",
  ...over,
});
const routerSays = new Map([
  ["HHNHSB", new Date("2026-12-04T20:24:59.000Z")],
  ["AUTOLOGIN", new Date("2026-12-06T17:16:11.000Z")],
  ["RENEWED", new Date("2026-12-05T10:00:00.000Z")],
  ["ELSEWHERE", new Date("2026-12-04T20:00:00.000Z")],
]);
const fixes = expiryCorrections(
  [
    // Stored from a WAT comment read as UTC: an hour late.
    stored({ id: "HHNHSB", expiresAt: new Date("2026-12-04T21:24:59.000Z") }),
    // Stamped by us at auto-login, a fraction of a second off the router.
    stored({ id: "AUTOLOGIN", expiresAt: new Date("2026-12-06T17:16:11.502Z") }),
    // A renewal whose router write did not happen: a real disagreement.
    stored({ id: "RENEWED", expiresAt: new Date("2026-12-08T10:00:00.000Z") }),
    // Another router's location.
    stored({ id: "ELSEWHERE", expiresAt: new Date("2026-12-04T21:00:00.000Z"), locationId: "loc-b" }),
    // Not started.
    stored({ id: "NOTSTARTED", expiresAt: null }),
  ],
  routerSays,
  loc
);
check("only the timezone mistake is corrected", fixes.map((f) => f.id).join(","), "HHNHSB");
check("onto what the router enforces", iso(fixes[0]?.to ?? null), "2026-12-04T20:24:59.000Z");

console.log("\nEnding sessions on an ended plan\n");

const users = new Map<string, Pick<HotspotUser, "limit-uptime">>([
  ["QZOLGU3H", { "limit-uptime": "1s" }],
  ["RENEWED", { "limit-uptime": "1s" }],
  ["WINBOX", { "limit-uptime": "1s" }],
  ["RUNNING", { "limit-uptime": undefined }],
  ["LONGFORM", { "limit-uptime": "00:00:01" }],
  ["FAILED", { "limit-uptime": "1s" }],
]);
const statuses = new Map<string, string[]>([
  ["QZOLGU3H", ["expired"]],
  ["RENEWED", ["expired", "active"]],
  ["RUNNING", ["active"]],
  ["LONGFORM", ["expired", "expired"]],
  ["FAILED", ["failed"]],
]);
const ended = sessionsToEnd(
  [...users.keys()].map((user, i) => ({ ".id": `*${i}`, user })),
  users,
  statuses
);
check(
  "clamped and every voucher expired: QZOLGU3H and LONGFORM",
  ended.join(","),
  "*0,*4"
);

console.log("\nThe users page\n");

const NOW = new Date("2026-12-04T18:22:00.000Z");
function voucher(over: Partial<Voucher>): Voucher {
  return {
    id: "v1",
    userId: "u1",
    userEmail: "a@example.com",
    planId: "p",
    planName: "Daily Plan",
    locationId: "loc-a",
    locationName: "My Excellence",
    username: "TMREWNUS",
    password: "x",
    duration: "1 Day",
    status: "active",
    reference: "r",
    retryCount: 0,
    createdAt: new Date("2026-12-03T17:40:00.000Z"),
    expiresAt: null,
    ...over,
  } as Voucher;
}
const clamped = {
  ".id": "*1",
  name: "TMREWNUS",
  password: "x",
  profile: "Daily Plan",
  comment: "2026-12-04 18:42:55",
  "limit-uptime": "1s",
} as HotspotUser;
const DAILY = { routerDurationValue: 1, routerDurationUnit: "d" as const };

check(
  "TMREWNUS: router ended it, our close-out runs in 5 minutes",
  buildRow(clamped, voucher({ expiresAt: new Date(NOW.getTime() - 5 * MINUTE) }), NOW, DAILY, true, { offsetMinutes: 120, wrong: false }).drift,
  null
);
check(
  "but 40 minutes on, ours has failed to run",
  buildRow(clamped, voucher({ expiresAt: new Date(NOW.getTime() - 40 * MINUTE) }), NOW, DAILY, true, { offsetMinutes: 120, wrong: false }).drift,
  "Expired on the router while the platform still lists it as active"
);
check(
  "router ended it while ours says 20 minutes left",
  buildRow(clamped, voucher({ expiresAt: new Date(NOW.getTime() + 20 * MINUTE) }), NOW, DAILY, true, { offsetMinutes: 120, wrong: false }).drift,
  "Expired on the router while the platform still lists it as active"
);
check(
  "a long-form clamp counts as expired",
  buildRow({ ...clamped, "limit-uptime": "00:00:01" }, voucher({ status: "expired", expiresAt: NOW }), NOW, DAILY).status,
  "expired"
);
const wrongClock = buildRow(clamped, voucher({ expiresAt: new Date(NOW.getTime() + 3 * HOUR) }), NOW, DAILY, true, { offsetMinutes: 60, wrong: true });
check("a wrong clock is not drift per customer", wrongClock.drift, null);
check("it says why instead", wrongClock.note, "The router's clock is wrong, so its expiry times can't be trusted");
check(
  "a missing login still counts on a wrong clock",
  buildRow(null, voucher({ expiresAt: new Date(NOW.getTime() + 3 * HOUR) }), NOW, DAILY, true, { offsetMinutes: 60, wrong: true }).drift,
  "Sold through the platform but missing on the router"
);
check(
  "a router-created user's expiry is read at the router's offset",
  buildRow({ ...clamped, "limit-uptime": undefined }, null, NOW, null, true, { offsetMinutes: 120, wrong: false }).expiresAt,
  "2026-12-04T16:42:55.000Z"
);

console.log("\nExpiry comments that say their own offset\n");

check(
  "a tagged comment is read in its own offset, whatever the router says now",
  iso(parseRouterExpiryComment("2026-12-04 16:03:07+01:00", 120)),
  "2026-12-04T15:03:07.000Z"
);
check(
  "a negative offset",
  iso(parseRouterExpiryComment("2026-12-04 10:03:07-05:00", 60)),
  "2026-12-04T15:03:07.000Z"
);
check(
  "RouterOS 6 style, tagged",
  iso(parseRouterExpiryComment("dec/04/2026 16:03:07+01:00", null)),
  "2026-12-04T15:03:07.000Z"
);
check("a tagged comment has a style", routerExpiryCommentStyle("2026-12-04 16:03:07+01:00"), "iso");
check("an untagged one is untouched", splitOffsetTag("2026-12-04 16:03:07").offsetMinutes, null);
check("a broken tag is not a tag", splitOffsetTag("2026-12-04 16:03:07+31:00").offsetMinutes, null);
check(
  "written tagged only when asked",
  routerExpiryComment(instant, 60, true) + " / " + routerExpiryComment(instant, 60),
  "2026-12-05 18:53:01+01:00 / 2026-12-05 18:53:01"
);
check("no offset, no tag", routerExpiryComment(instant, null, true), routerExpiryComment(instant, null));
check(
  "a renewal of a tagged comment stays tagged, in the router's offset now",
  formatRouterExpiryComment(instant, "2026-12-01 09:00:00+01:00", 120),
  "2026-12-05 19:53:01+02:00"
);
check(
  "and with the offset unknown, in the one it had",
  formatRouterExpiryComment(instant, "2026-12-01 09:00:00+01:00", null),
  "2026-12-05 18:53:01+01:00"
);
check(
  "an untagged one is not tagged unless the sweeper reads tags",
  formatRouterExpiryComment(instant, "2026-12-01 09:00:00", 60),
  "2026-12-05 18:53:01"
);
check(
  "and is when it does",
  formatRouterExpiryComment(instant, "2026-12-01 09:00:00", 60, true),
  "2026-12-05 18:53:01+01:00"
);

console.log("\nThe scripts and the rollout\n");

check("the old on-login is ours", isOurProfileLoginScript(loginScriptV1("3d")), true);
check("the new one is ours", isOurProfileLoginScript(profileLoginScriptSource("12h")), true);
check("whatever the interval", isOurProfileLoginScript(loginScriptV1("25d").replace(/\n/g, "\r\n  ")), true);
check("a tenant's own is not", isOurProfileLoginScript(':log info "hello"'), false);
check("only the new one is current", isCurrentProfileLoginScript(loginScriptV1("1d")), false);
check("the new one is", isCurrentProfileLoginScript(profileLoginScriptSource("1d")), true);
check("duration read back", JSON.stringify(loginScriptDuration(loginScriptV1("25d"))), '{"value":25,"unit":"d"}');
check("hours too", JSON.stringify(loginScriptDuration(profileLoginScriptSource("12h"))), '{"value":12,"unit":"h"}');
check("the on-login converts the script's seconds into +hh:mm", profileLoginScriptSource("1d").includes("[:tonum $offRaw]"), true);
check("and so does the sweeper", profileExpiryScriptSource("Daily").includes("[:tonum $nowOffRaw]"), true);
check("the sweeper leaves tagged comments alone when its own offset is unknown", profileExpiryScriptSource("Daily").includes("($nowKnown or !$tagged)"), true);
check("the sweeper hands :totime hh:mm:00", profileExpiryScriptSource("Daily").includes('. ":00")'), true);

const rollNow = new Date("2026-12-04T18:00:00.000Z");
const ru = (name: string, profile: string, comment: string, extra: Partial<HotspotUser> = {}) =>
  ({ ".id": `*${name}`, name, password: "x", profile, comment, ...extra }) as HotspotUser;
const tagged = commentsToTag(
  [
    ru("RUNNING", "Daily", "2026-12-04 21:24:59"),
    ru("LEGACY", "Daily", "dec/05/2026 10:00:00"),
    ru("DONE", "Daily", "2026-12-04 10:00:00"),
    ru("CLAMPED", "Daily", "2026-12-05 10:00:00", { "limit-uptime": "1s" }),
    ru("ALREADY", "Daily", "2026-12-05 10:00:00+01:00"),
    ru("UNSTARTED", "Daily", "vc"),
    ru("FOREIGN", "Theirs", "2026-12-05 10:00:00"),
  ],
  new Set(["Daily"]),
  60,
  rollNow
);
check(
  "tag only running, untagged dates on our profiles",
  tagged.map((t) => `${t.name}=${t.comment}`).join(" "),
  "RUNNING=2026-12-04 21:24:59+01:00 LEGACY=dec/05/2026 10:00:00+01:00"
);

console.log("\nRepairing a zone autodetect chose\n");

check("Lagos is UTC+1", zoneOffsetMinutes("Africa/Lagos"), 60);
check("Kolkata is UTC+5:30", zoneOffsetMinutes("Asia/Kolkata"), 330);
check("UTC is 0", zoneOffsetMinutes("UTC"), 0);
check("an unknown zone is null", zoneOffsetMinutes("Mars/Olympus"), null);
check("autodetect east of us: tag at ours, the later reading", tagOffsetFor({ offsetMinutes: 120, zoneAutodetect: true }, 60), 60);
check("autodetect west of us: keep the router's, the later reading", tagOffsetFor({ offsetMinutes: 0, zoneAutodetect: true }, 60), 0);
check("a zone someone set by hand is the router's", tagOffsetFor({ offsetMinutes: 120, zoneAutodetect: false }, 60), 120);
check(
  "the clock written the way RouterOS 7.10+ reads it",
  JSON.stringify(routerClockFields(new Date("2026-12-04T23:30:05.000Z"), 60, true)),
  '{"date":"2026-12-05","time":"00:30:05"}'
);
check(
  "and the older way",
  JSON.stringify(routerClockFields(new Date("2026-12-04T23:30:05.000Z"), 60, false)),
  '{"date":"dec/05/2026","time":"00:30:05"}'
);

console.log("\nTelling the platform about a router stuck above zero\n");

const t0 = new Date("2026-12-04T17:00:00.000Z");
const later = (minutes: number) => new Date(t0.getTime() + minutes * MINUTE);
const first = attentionTransition({ attentionSince: null, attentionAlertedAt: null }, 3, t0);
check("first tick above zero starts the clock, no email", `${iso(first.attentionSince)} ${first.alert}`, `${t0.toISOString()} false`);
const half = attentionTransition(first, 3, later(45));
check("45 minutes in, still quiet", half.alert, false);
const hour = attentionTransition(half, 2, later(60));
check("an hour in, one email", `${hour.alert} ${iso(hour.attentionAlertedAt)}`, `true ${later(60).toISOString()}`);
const after = attentionTransition(hour, 2, later(120));
check("and not again", after.alert, false);
const clear = attentionTransition(after, 0, later(135));
check("zero clears it", `${clear.attentionSince} ${clear.attentionAlertedAt}`, "null null");
check("so the next stretch is a new alert", attentionTransition(clear, 1, later(140)).attentionSince?.getTime(), later(140).getTime());

console.log(failed ? `\n${failed} of ${total} failed.` : `\nAll ${total} cases passed.`);
process.exit(failed ? 1 : 0);
