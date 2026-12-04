/**
 * Keeping the platform's expiry and the router's in step, and making an
 * ended plan actually end.
 *
 * Three jobs, each closing a gap found on gex on 2026-12-04:
 *
 * 1. **`expiryCorrections`.** `Voucher.expiresAt` is filled from the
 *    router's comment, and every one of them had been read in the wrong
 *    timezone (lib/router-clock.ts). Reading with the right offset fixes new
 *    ones; this corrects the stored ones, and any a router timezone change
 *    moves later. Only a difference a timezone mistake explains (a whole
 *    number of quarter hours, up to 14 hours) is corrected. Anything else is
 *    left alone, because it may be a real disagreement, such as a renewal
 *    whose router write failed, and /admin/users is where that shows.
 *
 * 2. **`sessionsToEnd`.** The router's sweeper clamps an expired user's
 *    `limit-uptime`, but RouterOS works a session's time out at login, so
 *    someone already connected stays connected on a dead plan until they
 *    disconnect. QZOLGU3H was online for an hour past expiry. router-health
 *    ends those sessions, for platform users whose every voucher has ended.
 *
 * 3. **`enforceClosedOut`.** When voucher-expiry closes a voucher out, the
 *    login is clamped and its sessions ended there and then, instead of
 *    waiting up to an hour for the router's sweeper. The sweeper stays as
 *    the backstop for a router we cannot reach.
 *
 * A router-only user (made by hand in Winbox, no voucher behind it) is never
 * touched by any of this. Same rule as voucher-reap.
 *
 * The decisions are pure, for `npm run test:expiry-enforcement`.
 */
import { and, eq, inArray, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { vouchers } from "@/lib/db-schema";
import {
  clampHotspotUser,
  findActiveSessionsForUser,
  findHotspotUser,
  getActiveSessions,
  removeActiveSession,
  type ActiveSession,
  type HotspotUser,
  type RouterConfig,
} from "@/lib/mikrotik";
import { CLAMPED_UPTIME_VALUES } from "@/lib/router-expiry-scripts";
import { getRouterForLocation } from "@/lib/router-config";

/* ------------------------------------------------------- 1. corrections */

export interface ExpiryView {
  id: string;
  username: string;
  locationId: string;
  expiresAt: Date | null;
}

export interface ExpiryCorrection {
  id: string;
  username: string;
  from: Date;
  to: Date;
}

const QUARTER_HOUR_MS = 15 * 60 * 1000;
/** Seconds apart is the same expiry written by two clocks, not a mistake. */
const SAME_EXPIRY_MS = 2 * 60 * 1000;
/** The widest gap between two real timezones. */
const MAX_ZONE_GAP_MS = 14 * 60 * 60 * 1000;

/** A difference a wrong timezone, and nothing else, would produce. */
export function looksLikeZoneMistake(diffMs: number): boolean {
  const gap = Math.abs(diffMs);
  if (gap <= SAME_EXPIRY_MS || gap > MAX_ZONE_GAP_MS + SAME_EXPIRY_MS) return false;
  const off = gap % QUARTER_HOUR_MS;
  return off <= SAME_EXPIRY_MS || QUARTER_HOUR_MS - off <= SAME_EXPIRY_MS;
}

/**
 * Stored expiries to move onto what the router will actually enforce.
 * `routerExpiry` must be parsed with the router's real offset, read live:
 * correcting against a guessed offset would just move the mistake.
 */
export function expiryCorrections(
  active: ExpiryView[],
  routerExpiry: Map<string, Date>,
  locationIds: Set<string>
): ExpiryCorrection[] {
  const out: ExpiryCorrection[] = [];
  for (const v of active) {
    if (!v.expiresAt || !locationIds.has(v.locationId)) continue;
    const router = routerExpiry.get(v.username);
    if (!router) continue;
    const diff = router.getTime() - v.expiresAt.getTime();
    if (!looksLikeZoneMistake(diff)) continue;
    out.push({ id: v.id, username: v.username, from: v.expiresAt, to: router });
  }
  return out;
}

/* --------------------------------------------------- 2. sessions to end */

export function isClamped(user: Pick<HotspotUser, "limit-uptime"> | null | undefined): boolean {
  const value = user?.["limit-uptime"];
  return value !== undefined && (CLAMPED_UPTIME_VALUES as readonly string[]).includes(value);
}

/**
 * Open sessions whose plan has ended by both sides' account: the router has
 * clamped the login, and every voucher we hold for that username is
 * `expired`. One `active` (a renewal), `failed` (paid, not delivered) or
 * absent voucher and the session is left alone.
 */
export function sessionsToEnd(
  sessions: Pick<ActiveSession, ".id" | "user">[],
  usersByName: Map<string, Pick<HotspotUser, "limit-uptime">>,
  statusesByUsername: Map<string, string[]>
): string[] {
  const ids: string[] = [];
  for (const s of sessions) {
    if (!isClamped(usersByName.get(s.user))) continue;
    const statuses = statusesByUsername.get(s.user);
    if (!statuses || statuses.length === 0) continue;
    if (!statuses.every((status) => status === "expired")) continue;
    ids.push(s[".id"]);
  }
  return ids;
}

/** Non-superseded voucher statuses per username, for the names given. */
async function statusesFor(
  tenantId: string,
  usernames: string[]
): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (usernames.length === 0) return map;
  const rows = await db()
    .select({ username: vouchers.username, status: vouchers.status })
    .from(vouchers)
    .where(
      and(
        eq(vouchers.tenantId, tenantId),
        inArray(vouchers.username, usernames),
        ne(vouchers.status, "superseded")
      )
    );
  for (const r of rows) {
    if (!map.has(r.username)) map.set(r.username, []);
    map.get(r.username)!.push(r.status);
  }
  return map;
}

/**
 * router-health's half: ends every session the router has already expired.
 * Returns how many were ended. Throws only on a database error.
 */
export async function endExpiredSessions(
  tenantId: string,
  config: RouterConfig,
  users: HotspotUser[]
): Promise<number> {
  const clamped = new Map(
    users.filter((u) => isClamped(u)).map((u) => [u.name, u])
  );
  if (clamped.size === 0) return 0;

  const listed = await getActiveSessions(config);
  if (!listed.success || !listed.data) return 0;
  const candidates = listed.data.filter((s) => clamped.has(s.user));
  if (candidates.length === 0) return 0;

  const statuses = await statusesFor(
    tenantId,
    [...new Set(candidates.map((s) => s.user))]
  );
  let ended = 0;
  for (const id of sessionsToEnd(candidates, clamped, statuses)) {
    const removed = await removeActiveSession(config, id);
    if (removed.success) ended++;
  }
  if (ended > 0) console.info(`[expiry] ended ${ended} expired session(s) for tenant ${tenantId}`);
  return ended;
}

/* ------------------------------------------------ 3. at close-out time */

export interface ClosedOut {
  tenantId: string;
  locationId: string;
  username: string;
}

/** Most logins one voucher-expiry tick will touch; the sweeper does the rest. */
export const ENFORCE_PER_TICK = 100;

/**
 * Clamps each closed-out login and ends its sessions, unless another voucher
 * for that username is still running. Never throws: a router we cannot
 * reach is left to its own sweeper.
 */
export async function enforceClosedOut(
  closed: ClosedOut[],
  errors: string[]
): Promise<{ clamped: number; ended: number }> {
  let clamped = 0;
  let ended = 0;

  const byLocation = new Map<string, ClosedOut[]>();
  for (const c of closed.slice(0, ENFORCE_PER_TICK)) {
    const key = `${c.tenantId}:${c.locationId}`;
    if (!byLocation.has(key)) byLocation.set(key, []);
    byLocation.get(key)!.push(c);
  }

  for (const items of byLocation.values()) {
    const { tenantId, locationId } = items[0];
    try {
      const resolved = await getRouterForLocation(tenantId, locationId);
      if (!resolved) continue;
      const statuses = await statusesFor(tenantId, items.map((i) => i.username));

      for (const { username } of items) {
        // Renewed, or bought again on the same login: not ours to end.
        if (!(statuses.get(username) ?? []).every((s) => s === "expired")) continue;

        const user = await findHotspotUser(resolved.config, username);
        if (!user.success) break; // Unreachable: leave the rest to the sweeper.
        if (!user.data) continue;

        if (!isClamped(user.data)) {
          const result = await clampHotspotUser(resolved.config, user.data[".id"]);
          if (result.success) clamped++;
        }
        const sessions = await findActiveSessionsForUser(resolved.config, username);
        for (const s of sessions.success ? sessions.data ?? [] : []) {
          if ((await removeActiveSession(resolved.config, s[".id"])).success) ended++;
        }
      }
    } catch (error) {
      errors.push(`expiry enforcement ${tenantId}/${locationId}: ${String(error)}`);
    }
  }

  return { clamped, ended };
}
