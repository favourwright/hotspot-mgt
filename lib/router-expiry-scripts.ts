/**
 * The RouterOS source this app installs to clamp expired hotspot users, and
 * the recognisers for the global checker it used to install.
 *
 * No imports on purpose: `npm run test:expiry-scripts` exercises this file
 * directly, with no Firebase and no router.
 *
 * Two things went wrong with the sweep, both reported as router CPU load and
 * a log full of `hotspot user ... changed by scheduler:voucher-expiry-check`:
 *
 * 1. **It re-clamped users that were already clamped.** Every sweep ran
 *    `set limit-uptime=1s` on every expired user, forever, until
 *    `voucher-reap` deleted them. Each one is a config write and a log line.
 *    The sweep now reads `limit-uptime` first and writes only when it is not
 *    already `1s`, so a sweep writes only for a user who has just expired.
 *
 * 2. **The global checker was never removed.** Before 2026-09-24 the app
 *    installed one scheduler, `voucher-expiry-check`, running the script
 *    `check-voucher-expiry` over *every* hotspot user on the router, hourly.
 *    Commit dbe9917 replaced it with one scheduler per profile and never
 *    deleted the old one, so every router set up before then runs both.
 *    The oldest two versions of that script disable users outright instead
 *    of clamping them.
 *
 * The legacy script is deleted only when its source is, word for word, one
 * of the three versions this app shipped. A script with that name and any
 * other body is the tenant's own, and is left alone.
 */

export const LEGACY_EXPIRY_SCHEDULER_NAME = "voucher-expiry-check";
export const LEGACY_EXPIRY_SCRIPT_NAME = "check-voucher-expiry";

/** RouterOS reads a `limit-uptime` of 1s back as either of these. */
export const CLAMPED_UPTIME_VALUES = ["00:00:01", "1s"] as const;

/** Profile name as it appears in our script and scheduler names. */
function sanitizeProfileName(profileName: string): string {
  return profileName.replace(/\s+/g, "-").toLowerCase();
}

export function profileExpiryScriptName(profileName: string): string {
  return `vc-check-${sanitizeProfileName(profileName)}`;
}

export function profileExpirySchedulerName(profileName: string): string {
  return `vc-sched-${sanitizeProfileName(profileName)}`;
}

/** True when an installed sweeper body is already the current one. */
export function isCurrentProfileExpiryScript(
  profileName: string,
  installed: string | undefined
): boolean {
  if (!installed) return false;
  return normaliseSource(installed) === normaliseSource(profileExpiryScriptSource(profileName));
}

/** Escapes a value for a double-quoted RouterOS string literal. */
function routerString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$");
}

/**
 * Which generation of expiry scripts a router has, recorded on the router
 * row once router-health has upgraded it (`routers.expiryScriptsVersion`).
 *
 * 2: expiry comments carry the UTC offset they were written in
 *    (`2026-12-05 19:21:32+01:00`) and the sweeper compares in UTC, so a
 *    change of timezone on the router no longer moves anyone's expiry.
 */
export const EXPIRY_SCRIPTS_VERSION = 2;

/**
 * Sets the local `name` to the router's UTC offset as `+hh:mm`, or to ""
 * when it cannot be read.
 *
 * Needed because a script does not see what REST does: REST reports
 * `gmt-offset` as `+02:00`, but inside a script it is a number of seconds
 * (`7200`, found on gex's RouterOS 7.25.2 by
 * scripts/verify-router-expiry-scripts.mts before any of this shipped).
 * A negative offset may come back as its unsigned 32-bit form, so anything
 * above 2^31 is taken as negative. The `+hh:mm` form is accepted as is, in
 * case a version reports that.
 *
 * `source` is a RouterOS expression, for the verify script to feed values.
 */
export function offsetSnippet(name: string, source = "[/system clock get gmt-offset]"): string {
  const v = name;
  const r = (suffix = "") => "$" + v + suffix;
  return [
    `:local ${v}Raw [:tostr ${source}]`,
    `:local ${v} ""`,
    `:if ([:typeof [:find ${r("Raw")} ":"]] != "nil") do={`,
    `  :if ([:len ${r("Raw")}] = 6) do={ :set ${v} ${r("Raw")} }`,
    `} else={`,
    `  :local ${v}Sec [:tonum ${r("Raw")}]`,
    `  :if ([:typeof ${r("Sec")}] = "num") do={`,
    `    :if (${r("Sec")} > 2147483647) do={ :set ${v}Sec (${r("Sec")} - 4294967296) }`,
    `    :local ${v}Sign "+"`,
    `    :if (${r("Sec")} < 0) do={ :set ${v}Sign "-"; :set ${v}Sec (0 - ${r("Sec")}) }`,
    `    :if (${r("Sec")} <= 50400) do={`,
    `      :local ${v}H (${r("Sec")} / 3600)`,
    `      :local ${v}M ((${r("Sec")} % 3600) / 60)`,
    `      :if (${r("H")} < 10) do={ :set ${v}H ("0" . ${r("H")}) }`,
    `      :if (${r("M")} < 10) do={ :set ${v}M ("0" . ${r("M")}) }`,
    `      :set ${v} (${r("Sign")} . ${r("H")} . ":" . ${r("M")})`,
    `    }`,
    `  }`,
    `}`,
  ].join("\n");
}

function indent(source: string, by: string): string {
  return source
    .split("\n")
    .map((line) => by + line)
    .join("\n");
}

/**
 * The profile's `on-login` script: on a customer's first login, writes
 * `now + duration` into their comment, followed by the router's UTC offset.
 *
 * The expiry itself comes from a throwaway scheduler's `next-run`, the way
 * it always has: RouterOS has no date arithmetic, but it will tell you when
 * a scheduler with that interval next fires. The offset is appended only
 * when it can be read (`offsetSnippet`), so a router that reports it some
 * other way gets the untagged comment it got before rather than one nothing
 * can parse.
 */
export function profileLoginScriptSource(routerDuration: string): string {
  return `:local comment [/ip hotspot user get [/ip hotspot user find where name=$username] comment]
:local ucode [:pick $comment 0 2]
:if ($ucode = "vc" or $ucode = "up" or $comment = "") do={
${indent(offsetSnippet("off"), "  ")}
  :local date [/system clock get date]
  :local year [:pick $date 7 11]
  :local month [:pick $date 0 3]
  /sys sch add name=$username disable=no start-date=$date interval="${routerString(routerDuration)}"
  :delay 5s
  :local exp [/sys sch get [/sys sch find where name=$username] next-run]
  :local getxp [:len $exp]
  :if ($getxp = 15) do={
    :local d [:pick $exp 0 6]
    :local t [:pick $exp 7 16]
    :local s "/"
    :local exp ("$d$s$year $t")
    /ip hotspot user set comment=($exp . $off) [find where name=$username]
  }
  :if ($getxp = 8) do={
    /ip hotspot user set comment=("$date $exp" . $off) [find where name=$username]
  }
  :if ($getxp > 15) do={
    /ip hotspot user set comment=($exp . $off) [find where name=$username]
  }
  :delay 5s
  /sys sch remove [find where name=$username]
}`;
}

/** The only `on-login` body this app shipped before version 2 (75b3c6d). */
export function loginScriptV1(routerDuration: string): string {
  return `:local comment [/ip hotspot user get [/ip hotspot user find where name=$username] comment]
:local ucode [:pick $comment 0 2]
:if ($ucode = "vc" or $ucode = "up" or $comment = "") do={
  :local date [/system clock get date]
  :local year [:pick $date 7 11]
  :local month [:pick $date 0 3]
  /sys sch add name=$username disable=no start-date=$date interval="${routerDuration}"
  :delay 5s
  :local exp [/sys sch get [/sys sch find where name=$username] next-run]
  :local getxp [:len $exp]
  :if ($getxp = 15) do={
    :local d [:pick $exp 0 6]
    :local t [:pick $exp 7 16]
    :local s "/"
    :local exp ("$d$s$year $t")
    /ip hotspot user set comment=$exp [find where name=$username]
  }
  :if ($getxp = 8) do={
    /ip hotspot user set comment="$date $exp" [find where name=$username]
  }
  :if ($getxp > 15) do={
    /ip hotspot user set comment=$exp [find where name=$username]
  }
  :delay 5s
  /sys sch remove [find where name=$username]
}`;
}

/** The interval is the plan's, so it is not part of what makes a body ours. */
function withoutInterval(source: string): string {
  return normaliseSource(source).replace(/interval="[^"]*"/, 'interval=""');
}

/**
 * Whether a profile's `on-login` is one this app installed, any version.
 * A profile whose script is the tenant's own is never touched by the
 * automatic upgrade; the owner can still push ours from the plans page.
 */
export function isOurProfileLoginScript(installed: string | undefined): boolean {
  if (!installed) return false;
  const body = withoutInterval(installed);
  return (
    body === withoutInterval(profileLoginScriptSource("1d")) ||
    body === withoutInterval(loginScriptV1("1d"))
  );
}

/** True when the installed `on-login` already writes tagged comments. */
export function isCurrentProfileLoginScript(installed: string | undefined): boolean {
  if (!installed) return false;
  return withoutInterval(installed) === withoutInterval(profileLoginScriptSource("1d"));
}

/**
 * The per-profile sweeper (`vc-check-<profile>`).
 *
 * The clock is read once per sweep rather than once per user, and a user
 * whose `limit-uptime` is already the clamp value is skipped before its
 * comment is even parsed. A user whose clamp was cleared (a renewal writes
 * `limit-uptime=0`) is not `1s`, so it is still clamped again if its comment
 * says it has expired - the same outcome as before, minus the repeat writes.
 *
 * ## Comparing in UTC
 *
 * A comment ending `+hh:mm` or `-hh:mm` says which offset it was written
 * in. Expired means `exp - itsOffset < now - nowOffset`, which is compared
 * as `exp + nowOffset < now + itsOffset` so that nothing goes negative. A
 * comment with no offset is taken to be in the router's current one, which
 * is exactly what the previous sweeper did. If the router's own offset
 * cannot be read, tagged comments are left alone rather than compared
 * against a guess; the platform's close-out still ends them on time. `:totime` is given `hh:mm:00`,
 * never a bare `hh:mm`, so it cannot be read as minutes and seconds.
 */
export function profileExpiryScriptSource(profileName: string): string {
  const profile = routerString(profileName);
  return `:local nowDate [/system clock get date]
:local nowClock [/system clock get time]
:local nowStr ("$nowDate $nowClock")
:local nowTime [:totime $nowStr]
:local nowKnown true
${offsetSnippet("nowOff")}
:if ($nowOff = "") do={ :set nowOff "+00:00"; :set nowKnown false }
:local nowAbs [:totime ([:pick $nowOff 1 6] . ":00")]
:foreach u in=[/ip hotspot user find profile="${profile}"] do={
  :local lu [:tostr [/ip hotspot user get $u limit-uptime]]
  :if ($lu != "${CLAMPED_UPTIME_VALUES[0]}" and $lu != "${CLAMPED_UPTIME_VALUES[1]}") do={
    :local comment [/ip hotspot user get $u comment]
    :local ucode [:pick $comment 0 2]
    :if ([:len $comment] > 10 and $ucode != "vc") do={
      :local len [:len $comment]
      :local base $comment
      :local off $nowOff
      :local sign [:pick $comment ($len - 6) ($len - 5)]
      :local tagged false
      :if (($sign = "+" or $sign = "-") and [:pick $comment ($len - 3) ($len - 2)] = ":") do={
        :set off [:pick $comment ($len - 6) $len]
        :set base [:pick $comment 0 ($len - 6)]
        :set tagged true
      }
      :local expTime [:totime $base]
      :local offAbs [:totime ([:pick $off 1 6] . ":00")]
      :local a $expTime
      :local b $nowTime
      :if ([:pick $off 0 1] = "-") do={ :set a ($a + $offAbs) } else={ :set b ($b + $offAbs) }
      :if ([:pick $nowOff 0 1] = "-") do={ :set b ($b + $nowAbs) } else={ :set a ($a + $nowAbs) }
      :if ($b > $a and ($nowKnown or !$tagged)) do={
        /ip hotspot user set limit-uptime=1s $u
      }
    }
  }
}`;
}

/**
 * Every body the global `check-voucher-expiry` script ever shipped with,
 * copied from git history (704e1bc, 75b3c6d, 8ce68ab/dbe9917~1).
 */
const LEGACY_EXPIRY_SCRIPT_SOURCES = [
  `:foreach u in=[/ip hotspot user find] do={
  :local comment [/ip hotspot user get $u comment]
  :if ([:len $comment] > 10) do={
    :if ($comment != "vc") do={
      :local now [/system clock get date]
      :local nowtime [/system clock get time]
      :local expdate [:pick $comment 0 11]
      :local exptime [:pick $comment 12 21]
      :if ($now > $expdate) do={
        /ip hotspot user disable $u
      } else={
        :if ($now = $expdate and $nowtime >= $exptime) do={
          /ip hotspot user disable $u
        }
      }
    }
  }
}`,
  `:foreach u in=[/ip hotspot user find] do={
  :local comment [/ip hotspot user get $u comment]
  :local ucode [:pick $comment 0 2]
  :if ([:len $comment] > 10 and $ucode != "vc") do={
    :local expStr $comment
    :local expTime [:totime $expStr]
    :local nowDate [/system clock get date]
    :local nowTime [/system clock get time]
    :local nowStr ("$nowDate $nowTime")
    :local nowTime [:totime $nowStr]
    :if ($nowTime > $expTime) do={
      /ip hotspot user disable $u
    }
  }
}`,
  `:foreach u in=[/ip hotspot user find] do={
  :local comment [/ip hotspot user get $u comment]
  :local ucode [:pick $comment 0 2]
  :if ([:len $comment] > 10 and $ucode != "vc") do={
    :local expStr $comment
    :local expTime [:totime $expStr]
    :local nowDate [/system clock get date]
    :local nowTime [/system clock get time]
    :local nowStr ("$nowDate $nowTime")
    :local nowTime [:totime $nowStr]
    :if ($nowTime > $expTime) do={
      /ip hotspot user set limit-uptime=1s $u
    }
  }
}`,
];

/** Whitespace-insensitive: RouterOS may store `\r\n` and re-indent. */
function normaliseSource(source: string): string {
  return source.replace(/\s+/g, " ").trim();
}

const LEGACY_NORMALISED = new Set(LEGACY_EXPIRY_SCRIPT_SOURCES.map(normaliseSource));

/** True only for a script body this app itself installed. */
export function isOurLegacyExpiryScript(source: string | undefined): boolean {
  if (!source) return false;
  return LEGACY_NORMALISED.has(normaliseSource(source));
}

/** True only for the scheduler this app installed to run that script. */
export function isOurLegacyExpiryScheduler(onEvent: string | undefined): boolean {
  return (onEvent ?? "").trim() === LEGACY_EXPIRY_SCRIPT_NAME;
}
