/**
 * Bringing a router up to the current expiry scripts, once, from
 * router-health.
 *
 * Version 2 (lib/router-expiry-scripts.ts) makes a router's expiries
 * independent of its timezone: the on-login script tags each expiry with
 * the offset it was written in, and the sweeper compares in UTC. Every
 * router set up before it needs three things, in this order:
 *
 * 1. **The scripts**, on every profile whose `on-login` this app installed,
 *    at the duration already in that script. A profile running the tenant's
 *    own script is left alone, the same rule as the legacy checker cleanup.
 * 2. **Tag the running expiries** with the router's current offset. Until
 *    then they are read in whatever the offset is at sweep time, which is
 *    the old behaviour; tagging fixes each one to the moment it is enforced
 *    at today, so nothing moves on the day of the upgrade and nothing moves
 *    after it either. Bounded per tick.
 * 3. **Pin the clock**: turn timezone autodetect off (it goes by the public
 *    address, which on Starlink can be another country) and set the
 *    platform's zone, and turn NTP on if it is off. Only after 2, and only
 *    when no running expiry on a profile we do not manage is still untagged,
 *    so the zone change cannot move anybody's expiry.
 *
 * `routers.expiryScriptsVersion` is set only when all three are done, so a
 * router that refuses any step is simply tried again next tick. New routers
 * go through the same path on their first tick online; new plans get the
 * current scripts from the push the plan dialog already makes.
 */
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { routers as routersTable } from "@/lib/db-schema";
import {
  enableRouterNtp,
  getRouterNtpClient,
  listHotspotProfiles,
  pinRouterTimeZone,
  pushProfileLoginScript,
  routerReadsOffsetTags,
  setHotspotUserComment,
  type HotspotUser,
  type RouterConfig,
} from "@/lib/mikrotik";
import {
  EXPIRY_SCRIPTS_VERSION,
  isCurrentProfileLoginScript,
  isOurProfileLoginScript,
} from "@/lib/router-expiry-scripts";
import {
  formatOffsetTag,
  parseRouterExpiryComment,
  routerExpiryCommentStyle,
  splitOffsetTag,
} from "@/lib/hotspot-users";
import { isClamped } from "@/lib/expiry-enforcement";
import type { RouterClock } from "@/lib/router-clock";
import { DISPLAY_TIME_ZONE } from "@/lib/utils";

/** Most comments tagged per router per tick. */
export const TAGS_PER_TICK = 200;

export const DEFAULT_NTP_SERVERS = "time.google.com,pool.ntp.org";

/**
 * Users whose expiry should be tagged now: on an upgraded profile, an
 * untagged date the router can read, not already ended. Pure, for tests.
 */
export function commentsToTag(
  users: HotspotUser[],
  profiles: Set<string>,
  offsetMinutes: number,
  now: Date
): Array<{ id: string; name: string; comment: string }> {
  const out: Array<{ id: string; name: string; comment: string }> = [];
  const tag = formatOffsetTag(offsetMinutes);
  for (const u of users) {
    if (!profiles.has(u.profile) || isClamped(u)) continue;
    const comment = (u.comment ?? "").trim();
    const style = routerExpiryCommentStyle(comment);
    if (style !== "iso" && style !== "legacy") continue;
    if (splitOffsetTag(comment).offsetMinutes !== null) continue;
    const expiry = parseRouterExpiryComment(comment, offsetMinutes);
    if (!expiry || expiry.getTime() <= now.getTime()) continue;
    out.push({ id: u[".id"], name: u.name, comment: comment + tag });
  }
  return out;
}

export interface RolloutResult {
  done: boolean;
  profilesUpgraded: number;
  commentsTagged: number;
  clockPinned: boolean;
  errors: string[];
}

/** The plan duration baked into one of our on-login scripts (`interval="3d"`). */
export function loginScriptDuration(
  source: string | undefined
): { value: number; unit: "h" | "d" } | null {
  const match = /interval="(\d+)([hd])"/.exec(source ?? "");
  if (!match) return null;
  const value = Number(match[1]);
  return value > 0 ? { value, unit: match[2] as "h" | "d" } : null;
}

export async function upgradeRouterExpiry(
  tenantId: string,
  routerId: string,
  config: RouterConfig,
  users: HotspotUser[],
  clock: RouterClock | null
): Promise<RolloutResult> {
  const result: RolloutResult = {
    done: false,
    profilesUpgraded: 0,
    commentsTagged: 0,
    clockPinned: false,
    errors: [],
  };
  // Tagging needs the offset as it is now, read from the router just now.
  if (!clock) {
    result.errors.push("clock unreadable");
    return result;
  }

  // 1. Scripts, on every profile our on-login already runs on, plans or no
  //    plans: a profile a plan has since moved off still has customers on it.
  const profilesListed = await listHotspotProfiles(config);
  if (!profilesListed.success || !profilesListed.data) {
    result.errors.push(`profiles: ${profilesListed.error ?? "unreadable"}`);
    return result;
  }

  const ours = new Set<string>();
  for (const profile of profilesListed.data) {
    if (!isOurProfileLoginScript(profile["on-login"])) continue;
    const duration = loginScriptDuration(profile["on-login"]);
    if (!duration) continue;

    const current =
      isCurrentProfileLoginScript(profile["on-login"]) &&
      (await routerReadsOffsetTags(config, profile.name));
    if (!current) {
      const pushed = await pushProfileLoginScript(config, profile.name, duration.value, duration.unit);
      if (!pushed.success) {
        result.errors.push(`profile ${profile.name}: ${pushed.error}`);
        continue;
      }
      result.profilesUpgraded++;
    }
    ours.add(profile.name);
  }
  if (result.errors.length > 0) return result;

  // 2. Tag what is running, against the offset it is enforced at today.
  const pending = commentsToTag(users, ours, clock.offsetMinutes, new Date());
  for (const item of pending.slice(0, TAGS_PER_TICK)) {
    const written = await setHotspotUserComment(config, item.id, item.comment);
    if (written.success) result.commentsTagged++;
    else result.errors.push(`tag ${item.name}: ${written.error}`);
  }
  if (pending.length > TAGS_PER_TICK || result.errors.length > 0) return result;

  // 3. The clock. Correctness no longer depends on it; readable times in
  //    Winbox, and a clock that keeps right, still do.
  // Not while any running expiry is still untagged on a profile we do not
  // manage: changing the zone would move it. That router keeps its zone and
  // the owner hears about any change from router-health.
  const untaggedElsewhere = commentsToTag(
    users.filter((u) => !ours.has(u.profile)),
    new Set(users.map((u) => u.profile)),
    clock.offsetMinutes,
    new Date()
  ).length;
  if (clock.zoneAutodetect === true && untaggedElsewhere === 0) {
    const pinned = await pinRouterTimeZone(config, DISPLAY_TIME_ZONE);
    if (!pinned.success) {
      result.errors.push(`timezone: ${pinned.error}`);
      return result;
    }
    result.clockPinned = true;
  }
  const ntp = await getRouterNtpClient(config);
  if (ntp.success && ntp.data && !Array.isArray(ntp.data) && ntp.data.enabled !== "true") {
    const enabled = await enableRouterNtp(
      config,
      ntp.data.servers ? null : DEFAULT_NTP_SERVERS
    );
    if (!enabled.success) {
      result.errors.push(`ntp: ${enabled.error}`);
      return result;
    }
  }

  await db()
    .update(routersTable)
    .set({
      expiryScriptsVersion: EXPIRY_SCRIPTS_VERSION,
      // A zone we just set is not a change to tell the owner about: forget
      // the old offset so the next tick records the new one quietly.
      ...(result.clockPinned ? { clockOffsetMinutes: null } : {}),
    })
    .where(and(eq(routersTable.tenantId, tenantId), eq(routersTable.id, routerId)));
  result.done = true;
  return result;
}
