import {
  listHotspotUsers,
  profileSweepIntervalMinutes,
  HotspotUser,
} from "@/lib/mikrotik";
import { getRouterForLocation } from "@/lib/router-config";
import { CLAMPED_UPTIME_VALUES } from "@/lib/router-expiry-scripts";
import { clockIsWrong, readRouterClock, lastRouterClock, untaggedReadOffset } from "@/lib/router-clock";
import {
  getTenantPlans,
  getTenantVouchersByLocation,
} from "@/lib/firestore-helpers";
import { Plan, Voucher } from "@/types/schemas";

/**
 * Joins what the platform sold with what the router actually has.
 *
 * Neither side is complete on its own. Firestore knows who paid, for which
 * plan, and when it should expire. The router knows which users exist at
 * all - including ones created by hand in Winbox years before this app -
 * and how expiry is really being enforced.
 *
 * The join key is the username, which is the voucher code. Platform-created
 * users also carry `comment: "vc"` (see app/api/payment/verify/route.ts),
 * giving a second, independent signal.
 *
 * Where the two disagree is the point: those mismatches are what a tenant
 * needs to see, so they are surfaced as `drift` rather than hidden behind a
 * single reconciled status.
 */

export type UserSource = "platform" | "router";

/** Where a row's expiry date came from, since the two sources differ. */
export type ExpirySource = "platform" | "router-comment" | null;

export type RouterState = "present" | "absent" | "unknown";

export type UserStatus =
  | "active"
  | "expired"
  | "disabled"
  | "missing-on-router";

export interface MergedHotspotUser {
  username: string;
  source: UserSource;
  status: UserStatus;
  /**
   * A mismatch somebody has to act on, or null. Only this counts towards
   * "needs attention".
   */
  drift: string | null;
  /**
   * Why a row looks odd when nothing needs doing about it, such as a login
   * removed from the router after its plan had already ended. Shown quietly,
   * never counted.
   */
  note: string | null;
  onRouter: boolean;
  /**
   * What we know about this login on the router. "unknown" means the router
   * could not be asked, which is not the same as "absent": status then comes
   * from the platform's own records alone and nothing router-dependent
   * (drift, "not on router") is claimed.
   */
  routerState: RouterState;
  profile: string | null;
  comment: string | null;
  limitUptime: string | null;
  limitBytesTotal: string | null;
  /** Connected time consumed so far, as the router reports it. */
  uptimeUsed: string | null;
  /**
   * Created by the platform, per the comment marker - true even when no
   * voucher matched, which is what distinguishes "no expiry date exists"
   * from "this plan simply has not started yet".
   */
  platformManaged: boolean;
  disabledOnRouter: boolean;
  // Platform side - null for users the platform never sold.
  voucherId: string | null;
  planName: string | null;
  customerEmail: string | null;
  purchasedAt: string | null;
  expiresAt: string | null;
  expirySource: ExpirySource;
  voucherStatus: string | null;
}

export interface HotspotUsersResult {
  users: MergedHotspotUser[];
  /** False when the router could not be reached; platform rows are still returned. */
  routerReachable: boolean;
  routerError: string | null;
  locationName: string;
  routerName: string;
  /**
   * The router's clock, when it could be read. `wrong` is what the page
   * shows a notice for; skew is router minus ours, in seconds.
   */
  routerClock: { skewSeconds: number; offsetMinutes: number; wrong: boolean } | null;
  counts: {
    total: number;
    platform: number;
    routerOnly: number;
    needsAttention: number;
  };
}

// The on-router expiry script marks a user as finished by clamping
// limit-uptime to 1s, which RouterOS can read back as either of
// CLAMPED_UPTIME_VALUES. Treating that as "expired" is what lets the
// router's verdict override the platform's optimistic expiresAt.

const ROUTER_MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * Reads the expiry date a router-created user carries in its comment field.
 *
 * Two conventions exist in the wild and both are handled:
 *
 * 1. `expires:YYYY-MM-DD` embedded anywhere in the comment. This is what the
 *    scheduler actually deployed on routers looks for - it finds the token,
 *    takes the 10 characters after it, and compares them to the clock as a
 *    *string*, which is why the date has to be zero-padded ISO.
 * 2. The whole comment being a timestamp, which is what
 *    pushProfileExpiryScript in lib/mikrotik.ts writes and reads via
 *    :totime. Accepts both RouterOS date formats.
 *
 * Comments are free text that people edit by hand, so anything else returns
 * null and the row simply shows no expiry. Never throws.
 */
export function parseRouterExpiryComment(
  comment: string | null | undefined,
  offsetMinutes: number | null = null
): Date | null {
  if (!comment) return null;

  // Convention 1 - mirror the router's own extraction exactly: the 10
  // characters following the token, no trimming. A comment like
  // "expires: 2026-10-04" (note the space) is malformed to the router too,
  // so refusing to read it here keeps the page honest about what will
  // actually be enforced.
  const token = "expires:";
  const at = comment.indexOf(token);
  if (at !== -1) {
    const slice = comment.slice(at + token.length, at + token.length + 10);
    return parseIsoDay(slice, offsetMinutes);
  }

  const split = splitOffsetTag(comment.trim());
  const text = split.base;
  // A comment that says which offset it was written in is read in that one,
  // whatever the router's clock says today (EXPIRY_SCRIPTS_VERSION 2).
  if (split.offsetMinutes !== null) offsetMinutes = split.offsetMinutes;
  if (text.length <= 10) return null;
  if (text.slice(0, 2).toLowerCase() === "vc") return null;

  // Convention 2, RouterOS 7: "2026-10-04 15:30:00"
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
  if (iso) {
    return buildDate(
      Number(iso[1]),
      Number(iso[2]) - 1,
      Number(iso[3]),
      iso[4], iso[5], iso[6],
      offsetMinutes
    );
  }

  // Convention 2, RouterOS 6: "oct/04/2026 15:30:00"
  const legacy =
    /^([a-zA-Z]{3})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(text);
  if (legacy) {
    const month = ROUTER_MONTHS[legacy[1].toLowerCase()];
    if (month === undefined) return null;
    return buildDate(
      Number(legacy[3]),
      month,
      Number(legacy[2]),
      legacy[4], legacy[5], legacy[6],
      offsetMinutes
    );
  }

  return null;
}

/**
 * A bare `YYYY-MM-DD` from an `expires:` comment, resolved to the END of
 * that day.
 *
 * The router blocks a user only when `$expiry < $today` as strings, so on
 * the expiry date itself they are still allowed through. Treating the date
 * as midnight would mark them expired here a full day before the router
 * does.
 */
function parseIsoDay(value: string, offsetMinutes: number | null): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;

  const date = buildDate(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    "23", "59", "59",
    offsetMinutes
  );
  if (!date) return null;

  return new Date(date.getTime() + 999);
}

/**
 * Which of the comment conventions above a given comment is written in.
 *
 * Needed because renewing a voucher means writing a new expiry back into a
 * comment that is already there, and the router has to keep being able to
 * read it. Which format is in use depends on the RouterOS version that
 * wrote it - v6's scheduler reports `oct/04 15:30:00` and v7's reports
 * `2026-10-04 15:30:00` - so the only safe answer is to write back in
 * whatever style we found.
 */
export type RouterExpiryStyle = "token" | "iso" | "legacy";

/**
 * Splits the `+hh:mm` the version 2 on-login script appends
 * (lib/router-expiry-scripts.ts) off an expiry comment.
 */
export function splitOffsetTag(text: string): { base: string; offsetMinutes: number | null } {
  const match = /^(.*\d)([+-])(\d{2}):(\d{2})$/.exec(text);
  if (!match) return { base: text, offsetMinutes: null };
  const minutes = Number(match[3]) * 60 + Number(match[4]);
  if (Number(match[3]) > 14 || Number(match[4]) > 59) return { base: text, offsetMinutes: null };
  return { base: match[1], offsetMinutes: match[2] === "-" ? -minutes : minutes };
}

/** `+01:00`, as the router writes it. */
export function formatOffsetTag(offsetMinutes: number): string {
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function routerExpiryCommentStyle(
  comment: string | null | undefined
): RouterExpiryStyle | null {
  if (!comment) return null;
  if (comment.includes("expires:")) return "token";

  const text = splitOffsetTag(comment.trim()).base;
  if (text.length <= 10) return null;
  if (text.slice(0, 2).toLowerCase() === "vc") return null;

  if (/^\d{4}-\d{2}-\d{2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/.test(text)) {
    return "iso";
  }
  if (
    /^[a-zA-Z]{3}\/\d{1,2}\/\d{4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?$/.test(text)
  ) {
    return "legacy";
  }

  return null;
}

const ROUTER_MONTH_NAMES = [
  "jan", "feb", "mar", "apr", "may", "jun",
  "jul", "aug", "sep", "oct", "nov", "dec",
];

/**
 * The comment a user *we* create gets, when there is no existing comment to
 * take a format from.
 *
 * ISO, because that is what the router's own `on-login` script writes on
 * RouterOS 7 and therefore what every platform-sold user on these routers
 * already carries. Deliberately separate from `formatRouterExpiryComment`,
 * which returns null for a comment in no recognised format and must keep
 * doing so: there, an unreadable comment means "do not touch this user".
 * Here there is no previous comment to misread.
 *
 * Rendered in the server's own timezone, which is also how
 * `parseRouterExpiryComment` reads one back. The pair is symmetric, so a
 * date that came off a router comment and goes back into one survives the
 * round trip whatever either clock thinks (see `extendVoucher`).
 */
export function routerExpiryComment(
  expiresAt: Date,
  offsetMinutes: number | null = null,
  /**
   * Append the offset, which only a router running the version 2 sweeper
   * can read (`routerReadsOffsetTags`). An older sweeper hands the whole
   * comment to `:totime`, and a tag would stop it expiring anyone.
   */
  tag = false
): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const w = wallClock(expiresAt, offsetMinutes);
  return (
    `${w.year}-${pad(w.month + 1)}-${pad(w.day)} ` +
    `${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}` +
    (tag && offsetMinutes !== null ? formatOffsetTag(offsetMinutes) : "")
  );
}

/**
 * The wall-clock reading of an instant on a router `offsetMinutes` ahead of
 * UTC, or in this server's own zone when the router's offset is unknown.
 *
 * The router writes and reads every expiry comment in its own local time.
 * Rendering one in the server's zone instead is how the VPS (UTC) came to
 * read a WAT router's expiries an hour late, and a router whose timezone
 * autodetect moved it to UTC+2 two hours late (2026-12-04). See
 * lib/router-clock.ts.
 */
function wallClock(
  date: Date,
  offsetMinutes: number | null
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  if (offsetMinutes === null) {
    return {
      year: date.getFullYear(),
      month: date.getMonth(),
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      second: date.getSeconds(),
    };
  }
  const shifted = new Date(date.getTime() + offsetMinutes * 60_000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
  };
}

/**
 * Renders a new expiry into the comment format the router is already using.
 *
 * `previous` is the comment being replaced, and it matters for exactly one
 * style: `expires:` embeds the date inside free text the tenant may have
 * written around it, and the router finds it by looking at the ten
 * characters after the token. So that one is a surgical splice rather than a
 * rewrite, and the rest of the comment is left exactly as it was.
 *
 * Returns null for a comment in no recognised format. The caller must then
 * leave it alone: a comment we cannot read is one we cannot safely rewrite,
 * and guessing would hand the router a date its own script silently fails to
 * parse, which expires nobody and looks like nothing at all.
 */
export function formatRouterExpiryComment(
  expiresAt: Date,
  previous: string | null | undefined,
  offsetMinutes: number | null = null,
  /** As `routerExpiryComment`. A previous comment that was tagged is always tagged again. */
  tag = false
): string | null {
  const style = routerExpiryCommentStyle(previous);
  if (!style) return null;

  if (style !== "token") {
    const previousTag = splitOffsetTag(previous!.trim()).offsetMinutes;
    if (previousTag !== null) {
      tag = true;
      offsetMinutes ??= previousTag;
    }
  }

  const w = wallClock(expiresAt, offsetMinutes);
  const year = w.year;
  const month = w.month;
  const day = String(w.day).padStart(2, "0");
  const time = [w.hour, w.minute, w.second]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");

  if (style === "token") {
    const token = "expires:";
    const at = previous!.indexOf(token);
    const start = at + token.length;
    const iso = `${year}-${String(month + 1).padStart(2, "0")}-${day}`;
    return previous!.slice(0, start) + iso + previous!.slice(start + 10);
  }

  if (style === "iso") {
    return routerExpiryComment(expiresAt, offsetMinutes, tag);
  }

  return (
    `${ROUTER_MONTH_NAMES[month]}/${day}/${year} ${time}` +
    (tag && offsetMinutes !== null ? formatOffsetTag(offsetMinutes) : "")
  );
}

function buildDate(
  year: number,
  monthIndex: number,
  day: number,
  hour?: string,
  minute?: string,
  second?: string,
  offsetMinutes: number | null = null
): Date | null {
  const h = hour ? Number(hour) : 0;
  const mi = minute ? Number(minute) : 0;
  const s = second ? Number(second) : 0;

  if (offsetMinutes !== null) {
    const wall = new Date(Date.UTC(year, monthIndex, day, h, mi, s));
    if (Number.isNaN(wall.getTime())) return null;
    // Reject values JavaScript silently rolls over, e.g. a 31st of February.
    if (
      wall.getUTCFullYear() !== year ||
      wall.getUTCMonth() !== monthIndex ||
      wall.getUTCDate() !== day
    ) {
      return null;
    }
    return new Date(wall.getTime() - offsetMinutes * 60_000);
  }

  const date = new Date(year, monthIndex, day, h, mi, s);

  if (Number.isNaN(date.getTime())) return null;
  // Reject values JavaScript silently rolls over, e.g. a 31st of February.
  if (date.getFullYear() !== year || date.getMonth() !== monthIndex || date.getDate() !== day) {
    return null;
  }
  return date;
}

function isTrue(value: string | undefined): boolean {
  return value === "true" || value === "yes";
}

/**
 * Longest a voucher may sit past its expiry, still enabled on the router,
 * before that counts as the router failing to enforce rather than the
 * router simply not having looked yet.
 *
 * Expiry is not enforced the moment it falls due. The platform closes a
 * voucher out within minutes (the `voucher-expiry` cron runs every 10), but
 * the router clamps `limit-uptime` only when its per-profile sweeper next
 * fires, and for any plan of 12 hours or more that is hourly. Between those
 * two moments the two sides disagree, correctly, about a voucher that is
 * behaving exactly as designed.
 *
 * Reported as drift, that window produced "N users need attention" on every
 * single daily-plan expiry - three at once on 2026-10-15, cleared by itself
 * an hour later, with nothing wrong on either side. So the allowance is the
 * profile's own sweep interval, read from the same function that configured
 * the scheduler, plus a small margin for the sweep's own run time and for
 * the router's clock not being ours to the second.
 *
 * A plan we cannot find falls back to the longest interval any profile
 * uses. Staying quiet for an extra hour about a real enforcement failure is
 * cheap; crying drift on a healthy expiry is what this is fixing.
 */
const SWEEP_MARGIN_MS = 5 * 60 * 1000;
const MAX_SWEEP_INTERVAL_MINUTES = 60;

export function routerSweepGraceMs(
  plan: Pick<Plan, "routerDurationValue" | "routerDurationUnit"> | null
): number {
  const minutes = plan
    ? profileSweepIntervalMinutes(
        plan.routerDurationValue,
        plan.routerDurationUnit
      )
    : MAX_SWEEP_INTERVAL_MINUTES;

  return minutes * 60 * 1000 + SWEEP_MARGIN_MS;
}

/**
 * How long after our `expiresAt` the platform may still list a voucher as
 * active while the router has already ended it. voucher-expiry closes
 * vouchers out every 10 minutes, so for up to one interval the router is
 * simply first; the same allowance `routerSweepGraceMs` gives the router in
 * the other direction.
 */
export const PLATFORM_CLOSE_OUT_GRACE_MS = 15 * 60 * 1000;

/** What the router's clock says about trusting the expiry on it. */
export interface RowClock {
  /** The router's UTC offset; null reads comments in the server's zone. */
  offsetMinutes: number | null;
  /** The clock is too far out for any expiry on it to mean anything. */
  wrong: boolean;
}

export function buildRow(
  routerUser: HotspotUser | null,
  voucher: Voucher | null,
  now: Date,
  plan: Pick<Plan, "routerDurationValue" | "routerDurationUnit"> | null = null,
  routerKnown = true,
  clock: RowClock = { offsetMinutes: null, wrong: false }
): MergedHotspotUser {
  const onRouter = routerUser !== null;
  const routerState: RouterState = onRouter
    ? "present"
    : routerKnown
      ? "absent"
      : "unknown";
  const disabledOnRouter = isTrue(routerUser?.disabled);
  const limitUptime = routerUser?.["limit-uptime"] ?? null;
  const expiredOnRouter =
    limitUptime !== null &&
    (CLAMPED_UPTIME_VALUES as readonly string[]).includes(limitUptime);

  // A router-created user carries its expiry in the comment; a sold voucher
  // carries one in Firestore. Prefer the platform's when both exist, since
  // that is the one the customer was sold.
  const commentExpiry = parseRouterExpiryComment(
    routerUser?.comment,
    clock.offsetMinutes
  );
  const expiresAt = voucher?.expiresAt ?? commentExpiry;
  const expirySource: ExpirySource = voucher?.expiresAt
    ? "platform"
    : commentExpiry
      ? "router-comment"
      : null;

  const expiredByDate = Boolean(expiresAt && expiresAt.getTime() < now.getTime());
  /** How long ago it fell due, which is what the grace window is measured against. */
  const pastDueMs = expiresAt ? now.getTime() - expiresAt.getTime() : 0;

  // A login that is gone after its plan ended is the state the reaper would
  // have reached on its own a fortnight later. Whoever got there first,
  // nobody has lost access, so it reads as the expired plan it is.
  const endedAndGone = !onRouter && voucher?.status === "expired";
  // Removed on purpose, by the reaper or by the owner's Delete button, and
  // recorded. See `Voucher.routerUserReapedAt`.
  const removedOnPurpose = !onRouter && Boolean(voucher?.routerUserReapedAt);

  let status: UserStatus;
  if (routerState === "unknown") {
    // We could not ask, so say only what our own records establish: a plan
    // past its date, or already closed out, is expired whatever the router
    // says. Anything else is shown as active, with the router left unverified.
    status =
      voucher?.status === "expired" || expiredByDate ? "expired" : "active";
  } else if (endedAndGone) {
    status = "expired";
  } else if (!onRouter) {
    status = "missing-on-router";
  } else if (expiredOnRouter || expiredByDate || voucher?.status === "expired") {
    status = "expired";
  } else if (disabledOnRouter) {
    status = "disabled";
  } else {
    status = "active";
  }

  let drift: string | null = null;
  let note: string | null = null;
  if (routerState === "unknown") {
    // Nothing to reconcile against: no drift, no note.
  } else if (voucher && !onRouter) {
    // Only a plan that is still running, or one whose login never landed,
    // is someone who paid and cannot connect. Everything else here is a
    // removal nobody needs to act on, so it is explained rather than
    // counted. Counting them is how 23 expired codes, cleared off the
    // router by hand on starlinkkonnect in November 2026, became "23 users
    // need attention".
    if (removedOnPurpose) {
      note =
        voucher.routerUserRemovedBy === "owner"
          ? "You removed this login from the router"
          : "Removed from the router after the plan ended";
    } else if (endedAndGone) {
      note = "Removed from the router outside the platform after the plan ended";
    } else {
      drift = "Sold through the platform but missing on the router";
    }
  } else if (
    // Only flagged for sold vouchers. A router-created user whose comment
    // date has just passed is the normal case between the expiry script's
    // scheduled runs, not a problem worth warning about.
    //
    // The same is true of a *sold* voucher for the first sweep interval
    // after it falls due, which is what the grace window below is for. Our
    // close-out runs every 10 minutes and the router's sweeper hourly, so
    // without it every daily-plan expiry spends up to an hour reported as a
    // disagreement between two sides that are both working.
    expirySource === "platform" &&
    expiredByDate &&
    pastDueMs > routerSweepGraceMs(plan) &&
    onRouter &&
    !expiredOnRouter &&
    !disabledOnRouter
  ) {
    drift = "Past its expiry date but still enabled on the router";
  } else if (
    expiredOnRouter &&
    voucher &&
    voucher.status === "active" &&
    // The router got there first, inside the close-out interval: both
    // sides agree on the moment, ours just has not run yet.
    !(
      voucher.expiresAt &&
      pastDueMs >= 0 &&
      pastDueMs <= PLATFORM_CLOSE_OUT_GRACE_MS
    )
  ) {
    drift = "Expired on the router while the platform still lists it as active";
  }

  // A router whose clock is wrong ends plans at the wrong moment, and every
  // disagreement about expiry follows from that one fault. It is reported
  // once, as the clock (lib/router-clock.ts), not once per customer.
  if (
    clock.wrong &&
    drift !== null &&
    drift !== "Sold through the platform but missing on the router"
  ) {
    drift = null;
    note = "The router's clock is wrong, so its expiry times can't be trusted";
  }

  return {
    username: routerUser?.name ?? voucher?.username ?? "",
    source: voucher ? "platform" : "router",
    status,
    drift,
    note,
    onRouter,
    routerState,
    profile: routerUser?.profile ?? null,
    comment: routerUser?.comment ?? null,
    limitUptime,
    limitBytesTotal: routerUser?.["limit-bytes-total"] ?? null,
    uptimeUsed: routerUser?.uptime ?? null,
    platformManaged:
      routerUser?.comment?.slice(0, 2).toLowerCase() === "vc" || voucher !== null,
    disabledOnRouter,
    voucherId: voucher?.id ?? null,
    planName: voucher?.planName ?? null,
    customerEmail: voucher?.userEmail ?? null,
    purchasedAt: voucher?.createdAt.toISOString() ?? null,
    expiresAt: expiresAt?.toISOString() ?? null,
    expirySource,
    voucherStatus: voucher?.status ?? null,
  };
}

/**
 * Groups the tenant's vouchers by the username they put on the router.
 *
 * One username can now belong to several voucher documents, because a
 * renewal tops up the credential the customer already has rather than
 * issuing another one (lib/voucher-renewal.ts). Only one of them is the
 * live row, and `new Map(vouchers.map(...))` would pick whichever Firestore
 * happened to return last - so the newest wins explicitly, and every
 * superseded document is dropped before it can be mistaken for a sale the
 * router has lost track of.
 *
 * Superseded rows are left out rather than shown, for the same reason
 * archived ones are: this is the reconciliation view, and the sale is still
 * counted everywhere that counts sales.
 */
function indexVouchersByUsername(vouchers: Voucher[]): Map<string, Voucher> {
  const byUsername = new Map<string, Voucher>();

  for (const voucher of vouchers) {
    if (voucher.status === "superseded") continue;

    const held = byUsername.get(voucher.username);
    if (!held || voucher.createdAt.getTime() > held.createdAt.getTime()) {
      byUsername.set(voucher.username, voucher);
    }
  }

  return byUsername;
}

/**
 * The one voucher that is the live row for a username, by the same rule
 * `indexVouchersByUsername` applies above: superseded documents are not it,
 * and of the rest the newest wins.
 *
 * Exported because the detail dialog needs the same answer for one user and
 * used to work it out with `vouchers.find(v => v.username === username)`.
 * That query is unordered, so after a renewal it returned whichever
 * document Firestore happened to hand back first - in practice the original
 * purchase, which is why the dialog showed the first purchase date and,
 * worse, the *first* payment's amount and reference next to a plan that had
 * been renewed since.
 */
export function liveVoucherFor(
  vouchers: Voucher[],
  username: string
): Voucher | null {
  let live: Voucher | null = null;

  for (const voucher of vouchers) {
    if (voucher.username !== username) continue;
    if (voucher.status === "superseded") continue;
    if (!live || voucher.createdAt.getTime() > live.createdAt.getTime()) {
      live = voucher;
    }
  }

  return live;
}

/**
 * The rows of /admin/users: every router user joined to its live voucher,
 * then every voucher left over with no login. Shared with router-health,
 * which counts the same `drift` rows per router to alert the platform when
 * they do not clear (`countNeedsAttention`), so the alert and the page can
 * never disagree about what needs attention.
 *
 * `routerUsers` null means the router could not be listed.
 */
export function mergeRows(
  routerUsers: HotspotUser[] | null,
  vouchers: Voucher[],
  plans: Pick<Plan, "id" | "routerDurationValue" | "routerDurationUnit">[],
  now: Date,
  rowClock: RowClock
): MergedHotspotUser[] {
  const vouchersByUsername = indexVouchersByUsername(vouchers);
  const plansById = new Map(plans.map((plan) => [plan.id, plan]));
  const planFor = (voucher: Voucher | null) =>
    voucher ? plansById.get(voucher.planId) ?? null : null;
  const users: MergedHotspotUser[] = [];

  if (routerUsers) {
    for (const routerUser of routerUsers) {
      const voucher = vouchersByUsername.get(routerUser.name) ?? null;
      if (voucher) vouchersByUsername.delete(routerUser.name);
      users.push(buildRow(routerUser, voucher, now, planFor(voucher), true, rowClock));
    }
  }

  // Whatever is left was sold but has no counterpart on the router. When the
  // router is unreachable these are all we can show, and they are listed as
  // platform rows rather than claimed to be missing.
  for (const voucher of vouchersByUsername.values()) {
    // Except the finished ones this app removed on purpose. Listing every
    // reaped voucher would grow the page by one row per expiry, forever.
    // A plan still running that the owner removed stays listed (quietly,
    // see `buildRow`), because this page is where Recreate lives if they
    // change their mind.
    if (voucher.routerUserReapedAt && voucher.status === "expired") continue;

    users.push(
      buildRow(null, voucher, now, planFor(voucher), routerUsers !== null, rowClock)
    );
  }

  users.sort((a, b) => a.username.localeCompare(b.username));
  return users;
}

export async function getMergedHotspotUsers(
  tenantId: string,
  locationId: string
): Promise<HotspotUsersResult | null> {
  const resolved = await getRouterForLocation(tenantId, locationId);
  if (!resolved) return null;

  // The router call is the one that can hang or fail, so it must never stop
  // the platform half from being shown.
  // The plans come along for one reason: how long the router is allowed to
  // take before a still-enabled expired voucher counts as drift depends on
  // that plan's profile sweep interval. See `routerSweepGraceMs`.
  const [routerResult, vouchers, plans, liveClock] = await Promise.all([
    listHotspotUsers(resolved.config),
    getTenantVouchersByLocation(tenantId, locationId),
    getTenantPlans(tenantId, locationId),
    readRouterClock(resolved.config),
  ]);

  // Comments are the router's wall-clock time; read them with its offset.
  const routerClock = liveClock ?? lastRouterClock(resolved.config);
  const rowClock: RowClock = {
    offsetMinutes: routerClock ? untaggedReadOffset(routerClock) : resolved.storedClockOffsetMinutes,
    wrong: clockIsWrong(liveClock),
  };

  const users = mergeRows(
    routerResult.success && routerResult.data ? routerResult.data : null,
    vouchers,
    plans,
    new Date(),
    rowClock
  );

  return {
    users,
    routerReachable: routerResult.success,
    routerError: routerResult.success ? null : routerResult.error ?? "Unknown error",
    locationName: resolved.locationName,
    routerName: resolved.routerName,
    routerClock: liveClock
      ? {
          skewSeconds: liveClock.skewSeconds,
          offsetMinutes: liveClock.offsetMinutes,
          wrong: rowClock.wrong,
        }
      : null,
    counts: {
      total: users.length,
      platform: users.filter((u) => u.source === "platform").length,
      routerOnly: users.filter((u) => u.source === "router").length,
      needsAttention: users.filter((u) => u.drift !== null).length,
    },
  };
}
