/**
 * A router's clock, as the router itself reports it.
 *
 * ## Why this exists
 *
 * Every expiry on a router is a wall-clock string in the router's own local
 * time: the profile's on-login script writes `now + duration` into the
 * user's comment, and the per-profile sweeper compares it against the
 * router's clock. The platform used to read and write those strings in the
 * *server's* zone, which is UTC on the VPS. A Lagos router's expiries were
 * therefore read an hour late. On 2026-12-04 gex's router restarted with
 * `time-zone-autodetect` on and came back as Africa/Blantyre (UTC+2): its
 * expiries were then read two hours late, every comment written before the
 * restart started ending an hour early, and /admin/users filled with rows
 * where one side said expired and the other active.
 *
 * So every caller that turns a comment into an instant, or an instant into
 * a comment, asks the router for its offset first. A failed read falls back
 * to the last offset seen for that router, then to the server's own zone,
 * which is the behaviour from before this module.
 *
 * ## A wrong clock
 *
 * Reading the offset handles any timezone. It cannot handle a clock that is
 * simply wrong (no NTP, a dead RTC battery after a power cut): then every
 * expiry the router writes is off by however far it has drifted. That is
 * measured here as `skewSeconds`, router-health emails the owner once when
 * it passes `CLOCK_SKEW_LIMIT_SECONDS`, and /admin/users stops calling
 * expiry disagreements on that router drift while it lasts.
 *
 * Pure parsing is exported for `npm run test:router-clock`.
 */
import { DISPLAY_TIME_ZONE } from "@/lib/utils";
import {
  getRouterClockFields,
  getRouterNtpClient,
  type RouterClockFields,
  type RouterConfig,
} from "@/lib/mikrotik";

export interface RouterClock {
  /** Minutes the router's local time is ahead of UTC. */
  offsetMinutes: number;
  /** Router time minus ours, in seconds; positive means the router is ahead. */
  skewSeconds: number;
  zoneName: string | null;
  /** Null when the router did not say. */
  zoneAutodetect: boolean | null;
  /** Null when the NTP client could not be read. */
  ntpSynced: boolean | null;
  /** `2026-12-04` (RouterOS 7.10+) rather than `dec/04/2026`. */
  isoDates: boolean;
  readAt: Date;
}

/**
 * How far a router's clock may be from ours before its expiries cannot be
 * trusted. Generous on purpose: the router's clock has one-second
 * resolution, the request takes time, and nothing a customer would notice
 * happens inside five minutes.
 */
export const CLOCK_SKEW_LIMIT_SECONDS = 5 * 60;

/** `+02:00`, `-03:30`, `+0100`. Null for anything else. */
export function parseGmtOffset(value: string | null | undefined): number | null {
  if (!value) return null;
  const match = /^([+-])(\d{1,2}):?(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (hours > 14 || minutes > 59) return null;
  const total = hours * 60 + minutes;
  return match[1] === "-" ? -total : total;
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * The instant a router's `date` and `time` describe, given its offset.
 * Accepts both date formats RouterOS 7 has used.
 */
export function routerClockInstant(
  date: string | undefined,
  time: string | undefined,
  offsetMinutes: number
): Date | null {
  if (!date || !time) return null;

  let year: number;
  let month: number;
  let day: number;
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  const legacy = /^([a-zA-Z]{3})\/(\d{1,2})\/(\d{4})$/.exec(date.trim());
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]) - 1;
    day = Number(iso[3]);
  } else if (legacy) {
    const m = MONTHS[legacy[1].toLowerCase()];
    if (m === undefined) return null;
    year = Number(legacy[3]);
    month = m;
    day = Number(legacy[2]);
  } else {
    return null;
  }

  const t = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(time.trim());
  if (!t) return null;

  const wall = Date.UTC(year, month, day, Number(t[1]), Number(t[2]), Number(t[3]));
  if (Number.isNaN(wall)) return null;
  return new Date(wall - offsetMinutes * 60_000);
}

/** The pure half of `readRouterClock`, for tests. */
export function clockFromFields(
  fields: RouterClockFields,
  ntp: { enabled?: string; status?: string } | null,
  /** Our time halfway through the request, which is the best guess at when the router read its clock. */
  ourNow: Date
): RouterClock | null {
  const offsetMinutes = parseGmtOffset(fields["gmt-offset"]);
  if (offsetMinutes === null) return null;
  const instant = routerClockInstant(fields.date, fields.time, offsetMinutes);
  if (!instant) return null;

  const autodetect = fields["time-zone-autodetect"];
  return {
    offsetMinutes,
    skewSeconds: Math.round((instant.getTime() - ourNow.getTime()) / 1000),
    zoneName: fields["time-zone-name"] ?? null,
    zoneAutodetect:
      autodetect === "true" || autodetect === "yes"
        ? true
        : autodetect === "false" || autodetect === "no"
          ? false
          : null,
    ntpSynced: ntp
      ? ntp.enabled === "true" && (ntp.status ?? "").startsWith("synchronized")
      : null,
    isoDates: /^\d{4}-/.test((fields.date ?? "").trim()),
    readAt: ourNow,
  };
}

/**
 * A timezone's UTC offset at a moment, in minutes: 60 for Africa/Lagos.
 * Null for a zone this runtime does not know.
 */
export function zoneOffsetMinutes(zone: string, at: Date = new Date()): number | null {
  try {
    const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
      .formatToParts(at)
      .find((p) => p.type === "timeZoneName")?.value;
    if (!name) return null;
    if (name === "GMT") return 0;
    return parseGmtOffset(name.replace(/^GMT/, ""));
  } catch {
    return null;
  }
}

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** `now` as the router's own date and time fields, for /system/clock/set. */
export function routerClockFields(
  now: Date,
  offsetMinutes: number,
  isoDates: boolean
): { date: string; time: string } {
  const wall = new Date(now.getTime() + offsetMinutes * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = isoDates
    ? `${wall.getUTCFullYear()}-${pad(wall.getUTCMonth() + 1)}-${pad(wall.getUTCDate())}`
    : `${MONTH_NAMES[wall.getUTCMonth()]}/${pad(wall.getUTCDate())}/${wall.getUTCFullYear()}`;
  const time = `${pad(wall.getUTCHours())}:${pad(wall.getUTCMinutes())}:${pad(wall.getUTCSeconds())}`;
  return { date, time };
}

/**
 * The offset to read this router's *untagged* expiry comments in. Its own,
 * unless autodetect chose the zone and it differs from the platform's: then
 * nobody can tell which zone a comment was written in (gex: Africa/Blantyre
 * over Starlink, after a restart), so the smaller of the two, which reads
 * every comment as the later instant. Whatever reads or tags an untagged
 * comment must use this, or a tick that reads before the rollout repairs the
 * zone ends plans early. Pure.
 */
export function untaggedReadOffset(
  clock: Pick<RouterClock, "offsetMinutes" | "zoneAutodetect">,
  platformOffset: number | null = zoneOffsetMinutes(DISPLAY_TIME_ZONE)
): number {
  if (clock.zoneAutodetect !== true || platformOffset === null) return clock.offsetMinutes;
  return Math.min(clock.offsetMinutes, platformOffset);
}

/** True when this router's expiries cannot be trusted at all. */
export function clockIsWrong(clock: Pick<RouterClock, "skewSeconds"> | null): boolean {
  return clock !== null && Math.abs(clock.skewSeconds) > CLOCK_SKEW_LIMIT_SECONDS;
}

/**
 * How long a clock read is reused. A page load reads the clock, and a sale
 * reads it again seconds later; asking the router twice for an offset that
 * changes only when someone reconfigures it buys nothing.
 */
const FRESH_MS = 60 * 1000;

const lastSeen = new Map<string, RouterClock>();

/**
 * Asks the router now. Never throws; null when the router could not say.
 * Every successful read is remembered as this router's last known clock.
 */
export async function readRouterClock(config: RouterConfig): Promise<RouterClock | null> {
  try {
    const before = Date.now();
    const [clock, ntp] = await Promise.all([
      getRouterClockFields(config),
      getRouterNtpClient(config),
    ]);
    const after = Date.now();
    if (!clock.success || !clock.data || Array.isArray(clock.data)) return null;

    const result = clockFromFields(
      clock.data,
      ntp.success && ntp.data && !Array.isArray(ntp.data) ? ntp.data : null,
      new Date((before + after) / 2)
    );
    if (result) lastSeen.set(config.ip, result);
    return result;
  } catch {
    return null;
  }
}

/**
 * The router's offset from UTC, for reading or writing an expiry comment.
 *
 * Read fresh unless one under a minute old is at hand. If the router cannot
 * be asked, the last offset seen for it, then `fallback` (the one
 * router-health stored), then null: and null makes the comment helpers in
 * lib/hotspot-users.ts use the server's own zone, the old behaviour.
 */
export async function routerOffsetMinutes(
  config: RouterConfig,
  fallback: number | null = null
): Promise<number | null> {
  const known = lastSeen.get(config.ip);
  if (known && Date.now() - known.readAt.getTime() < FRESH_MS) {
    return untaggedReadOffset(known);
  }
  const fresh = await readRouterClock(config);
  if (fresh) return untaggedReadOffset(fresh);
  const last = lastSeen.get(config.ip);
  return last ? untaggedReadOffset(last) : fallback;
}

/** The last clock read for a router, however old, or null. */
export function lastRouterClock(config: RouterConfig): RouterClock | null {
  return lastSeen.get(config.ip) ?? null;
}
