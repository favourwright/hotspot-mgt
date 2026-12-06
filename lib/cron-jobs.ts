/**
 * The scheduled work. Driven by an external cron-job.org account calling
 * /api/cron/<job> over HTTPS. The systemd units in deploy/ are a kept
 * fallback and are NOT installed on the VPS - see docs/cron-jobs.md before
 * concluding a job is broken.
 *
 * Every job here obeys the same three rules:
 *
 * 1. **Bounded.** The VPS is 956MB with an OOM in its history
 *    (docs/deployment.md), so nothing walks an unbounded collection or holds
 *    a whole tenant's vouchers in memory.
 * 2. **Idempotent.** A timer that fires every 15 minutes will re-run the same
 *    work all day. Anything that sends email records that it did, and acts on
 *    transitions rather than on states.
 * 3. **Partial failure is fine.** One unreachable router must not stop the
 *    other tenants being processed, so each unit of work is caught
 *    individually and reported in the summary.
 */

import { readAddon } from "@/lib/addon-row";
import { reapAbandonedPeers } from "@/lib/wg-peers";
import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  cronState,
  entitlements,
  feeWaivers,
  fulfilments,
  hookCalls,
  hookLinkStates,
  locations as locationsTable,
  paymentReviews,
  payments,
  pendingPurchases,
  reconcileSkips,
  routers as routersTable,
  tenants,
  vouchers,
  webhookDeliveries,
  webhookEvents,
} from "@/lib/db-schema";
import { byteOrder } from "@/lib/db-rows";
import {
  deleteHotspotUser,
  enableRouterNtp,
  getRouterNtpClient,
  listHotspotUsers,
  pinRouterTimeZone,
  setRouterClock,
  testRouterConnection,
  HotspotUser,
  type RouterConfig,
} from "@/lib/mikrotik";
import { getRouterForLocation } from "@/lib/router-config";
import { parseRouterExpiryComment } from "@/lib/hotspot-users";
import { routerLogin } from "@/lib/router-credentials";
import {
  USERNAME_CHUNK,
  chunk,
  nextReapRetries,
  reapRetriesOf,
  reapVerdict,
  reapViewOf,
  type ReapRetry,
  type ReapView,
} from "@/lib/voucher-reap";
import {
  notifyOwnerSalesDigest,
  notifyPlatformDailyDigest,
  notifyPlanFeeDue,
  notifyPlanFeeEnding,
  notifyPlanFeeLocked,
  notifyAddonRenewalDue,
  notifyRouterOffline,
  notifyRouterClock,
  notifyPlatformRouterAttention,
  notifyLoginsMissing,
  notifyVoucherExpiring,
} from "@/lib/notifications";
import {
  DISPLAY_TIME_ZONE,
  formatNaira,
  startOfTodayInDisplayZone,
} from "@/lib/utils";
import { planEntriesFor, readActiveVouchers, type ActiveVoucher } from "@/lib/plan-map";
import {
  clockIsWrong,
  readRouterClock,
  routerClockFields,
  untaggedReadOffset,
  zoneOffsetMinutes,
  type RouterClock,
} from "@/lib/router-clock";
import { commentsToTag, DEFAULT_NTP_SERVERS, upgradeRouterExpiry } from "@/lib/expiry-scripts-rollout";
import { attentionTransition, countRouterAttention, storeRouterAttention } from "@/lib/router-attention";
import { EXPIRY_SCRIPTS_VERSION } from "@/lib/router-expiry-scripts";
import {
  endExpiredSessions,
  enforceClosedOut,
  expiryCorrections,
  type ClosedOut,
} from "@/lib/expiry-enforcement";
import { missingLoginChanges, type MissingLoginView } from "@/lib/missing-logins";
import { getPortalBranding } from "@/lib/portal-branding";
import { brandSyncKey, portalBrandName, writePortalBrand } from "@/lib/portal-brand-sync";
import { locationLinkKey } from "@/lib/location-key";
import type { EffectiveBranding } from "@/lib/branding";
import { TenantBrandingSchema, type TenantBranding } from "@/types/schemas";
import { writePortalFile } from "@/lib/mikrotik";
import { fulfilVoucherPurchase } from "@/lib/voucher-fulfilment";
import { knomadPayConfigured, verifyKnomadPayCharge } from "@/lib/knomad-pay";
import {
  FEE_RATE_MIN_SALES,
  FEE_RATE_TOLERANCE_PERCENT,
  recentFeeRateDrift,
  recordSaleFees,
  SALE_FEE_CRON_LIMIT,
  SALE_FEE_CRON_PACE_MS,
  SALE_FEE_WINDOW_MS,
} from "@/lib/sale-fees";
import { saleNet } from "@/lib/sale-net";
import { listRecentPendingPurchases } from "@/lib/pending-purchases";
import { confirmBillingCharge, listPendingBillingCharges } from "@/lib/billing-charges";
import { ensureTenantPayee } from "@/lib/knomad-pay-payees";
import { resolveSaleBuyer } from "@/lib/sale-buyer";
import { runDueDeliveries } from "@/lib/webhooks";
import { runStatsRollup } from "@/lib/stats-rollup";
import { PLAN_MAP_FILE, buildPlanMap, tenantPortalUrl } from "@/lib/hotspot-portal";
import { getPlanFeeState } from "@/lib/fee-waivers";
import { getPlatformConfig } from "@/lib/platform-config";
import { applyDueScheduledPlanChange } from "@/lib/plan-change-apply";
import { sendDueOverflowStatements } from "@/lib/overflow-statement";
import { invalidateTenantFleet } from "@/lib/tenant-fleet";
import {
  activateGeneratedCodes,
  resumeStalledBatches,
} from "@/lib/voucher-generation";

/**
 * How long before a waiver closes the owner is warned.
 *
 * Three days, matching the entitlement grace window: long enough to act on,
 * short enough that the mail still reads as about something imminent.
 */
const PLAN_FEE_WARNING_MS = 3 * 24 * 60 * 60 * 1000;

export type CronJobName =
  | "router-health"
  | "voucher-expiry"
  | "payment-reconcile"
  | "sales-digest"
  | "plan-fee-due"
  | "voucher-reap"
  | "webhook-deliver";

export const CRON_JOBS: CronJobName[] = [
  "router-health",
  "voucher-expiry",
  "payment-reconcile",
  "sales-digest",
  "plan-fee-due",
  "voucher-reap",
  "webhook-deliver",
];

export function isCronJob(value: string): value is CronJobName {
  return (CRON_JOBS as string[]).includes(value);
}

export interface CronResult {
  job: CronJobName;
  ok: boolean;
  summary: Record<string, number>;
  errors: string[];
  ms: number;
}

/* ------------------------------------------------------------------ shared */

async function activeTenants(): Promise<
  Array<{
    id: string;
    businessName: string;
    /** The name on the router-rendered portal pages (lib/portal-brand-sync.ts). */
    portalName: string;
    /** Where the router's login shim sends visitors (tenantPortalUrl). */
    portalUrl: string | null;
    /** Whether the plan includes custom branding is read off this. */
    planId: string | null;
    branding: TenantBranding | null;
  }>
> {
  const rows = await db()
    .select({
      id: tenants.id,
      slug: tenants.slug,
      businessName: tenants.businessName,
      planId: tenants.planId,
      branding: tenants.branding,
    })
    .from(tenants)
    .where(eq(tenants.status, "active"))
    .orderBy(byteOrder(tenants.id));
  // The name comes along because the platform digest lists tenants by name,
  // and the branding because router-health needs it for every tenant with a
  // portal installed: both are on the row already read here.
  return rows.map((data) => {
    const branding = TenantBrandingSchema.safeParse(data.branding ?? {});
    return {
      id: data.id,
      businessName: data.businessName || data.id,
      portalName: portalBrandName(data),
      portalUrl: data.slug ? tenantPortalUrl(data.slug) : null,
      planId: data.planId || null,
      branding: branding.success ? branding.data : null,
    };
  });
}

/* ------------------------------------------------------- job: router-health */

/**
 * Polls every active tenant's routers. Reaching the router is the expensive
 * part, so everything that needs one shares the single connection:
 *
 *  - flips `Router.status` and emails the owner **on the transition into
 *    offline**, never on the state. A router down overnight would otherwise
 *    mail them every tick until morning.
 *  - reads each hotspot user's comment back and fills in `Voucher.expiresAt`
 *    for vouchers still holding null. The router's on-login script writes the
 *    real expiry there at first login; this is how that reaches Firestore for
 *    purchases the auto-login path in /api/payment/verify did not cover.
 *  - rewrites `plan.json` in every installed portal directory, which is
 *    the only way the router-rendered status and alogin pages can show a
 *    customer their expiry date and data allowance. See lib/plan-map.ts.
 *
 * That makes this job the heartbeat those pages depend on: if it stops, the
 * dates they show go stale rather than wrong, because the map is rewritten
 * whole on every pass.
 */
async function runRouterHealth(): Promise<Omit<CronResult, "job" | "ms">> {
  const errors: string[] = [];
  let checked = 0;
  let wentOffline = 0;
  let cameOnline = 0;
  let expiryFilled = 0;
  let mapsWritten = 0;
  let codesActivated = 0;
  let loginsMissing = 0;
  let expiryCorrected = 0;
  let sessionsEnded = 0;

  for (const tenant of await activeTenants()) {
    // Decided once per tenant per pass, and only if one of their portals is
    // actually looked at: the plan lookup behind it is skipped outright for
    // a tenant with nothing saved.
    let portalBrand: Promise<PortalBrand> | null = null;
    const brandFor = () =>
      (portalBrand ??= getPortalBranding(tenant.planId, tenant.branding).then(
        (branding) => ({
          brandName: tenant.portalName,
          portalUrl: tenant.portalUrl,
          branding,
          key: brandSyncKey(branding, tenant.branding?.version ?? 0),
        })
      ));

    let routers;
    try {
      routers = await db()
        .select()
        .from(routersTable)
        .where(and(eq(routersTable.tenantId, tenant.id), eq(routersTable.active, true)))
        .orderBy(byteOrder(routersTable.id));
    } catch (error) {
      errors.push(`tenant ${tenant.id}: ${String(error)}`);
      continue;
    }

    for (const router of routers) {
      checked++;

      // The tunnel address first, matching every other router call site. A
      // router reachable only over WireGuard was otherwise probed on its
      // LAN IP and reported as an outage it was not having.
      let login: ReturnType<typeof routerLogin>;
      try {
        login = routerLogin(router);
      } catch (error) {
        // Our key, not their router: reporting it offline would email the owner
        // about an outage they are not having.
        errors.push(`router ${router.id}: ${String(error)}`);
        continue;
      }
      const config = { ip: router.wireguardTunnelIp || router.routerIp, ...login };

      // A router with no IP yet has never finished provisioning. Not an
      // outage, so it is skipped rather than reported as one.
      if (!config.ip) continue;

      const reachable = await testRouterConnection(config);
      const previous = router.status;
      const next = reachable.success ? "online" : "offline";

      if (previous !== next) {
        try {
          await db()
            .update(routersTable)
            .set({ status: next, updatedAt: new Date() })
            .where(and(eq(routersTable.tenantId, tenant.id), eq(routersTable.id, router.id)));
          // The admin notice region names offline routers.
          invalidateTenantFleet(tenant.id);
        } catch (error) {
          errors.push(`router ${router.id}: ${String(error)}`);
        }
      }

      if (next === "offline") {
        // Only on the transition, and only from a state that was genuinely
        // working. "pending" means it never came up, which is a provisioning
        // problem the owner is already looking at.
        if (previous === "online") {
          wentOffline++;
          await notifyRouterOffline({
            tenantId: tenant.id,
            routerName: router.name || "Unnamed router",
            lastSeen: router.updatedAt,
          });
        }
        continue;
      }

      if (previous === "offline") cameOnline++;

      // Online, so do the per-user work while the connection is good.
      try {
        const synced = await syncRouterUsers(
          tenant.id,
          {
            id: router.id,
            name: router.name || "Unnamed router",
            clockOffsetMinutes: router.clockOffsetMinutes,
            clockProblemSince: router.clockProblemSince,
            expiryScriptsVersion: router.expiryScriptsVersion,
            attentionSince: router.attentionSince,
            attentionAlertedAt: router.attentionAlertedAt,
          },
          config,
          brandFor
        );
        expiryFilled += synced.filled;
        mapsWritten += synced.mapped;
        codesActivated += synced.activated;
        loginsMissing += synced.missing;
        expiryCorrected += synced.corrected;
        sessionsEnded += synced.ended;
      } catch (error) {
        errors.push(`expiry ${router.id}: ${String(error)}`);
      }
    }
  }

  // Tunnel addresses provisioned for a router that never arrived, or left
  // behind by a delete the VPS refused. See lib/wg-peers.ts.
  let peersReaped = 0;
  try {
    const reap = await reapAbandonedPeers();
    peersReaped = reap.reaped;
    if (reap.failed > 0) errors.push(`wg-peers: ${reap.failed} could not be removed`);
  } catch (error) {
    errors.push(`wg-peers: ${String(error)}`);
  }

  return {
    ok: errors.length === 0,
    summary: {
      checked,
      wentOffline,
      cameOnline,
      expiryFilled,
      mapsWritten,
      codesActivated,
      loginsMissing,
      expiryCorrected,
      sessionsEnded,
      peersReaped,
    },
    errors,
  };
}

/**
 * Everything that needs the router's hotspot user list, on one listing.
 *
 * Reaching the router is the expensive part of this job, and two separate
 * pieces of work need the same data, so they share a single call:
 *
 *  - `plan.json` is rewritten in every portal directory installed against
 *    this router, which is what the router-rendered status and alogin pages
 *    read to show a customer when their plan runs out and how much data is
 *    left on it.
 *  - vouchers still holding a null `expiresAt` are filled in from the
 *    comment the on-login script wrote at first login.
 *
 *  - active vouchers whose login has gone from the router, with nothing on
 *    record removing it, are reported to the owner once
 *    (lib/missing-logins.ts).
 *
 * None of these can fail the others: a router with no portal installed
 * still gets its vouchers backfilled, and a tenant with no pending vouchers
 * still gets a fresh map.
 */
async function syncRouterUsers(
  tenantId: string,
  router: {
    id: string;
    name: string;
    clockOffsetMinutes: number | null;
    clockProblemSince: Date | null;
    expiryScriptsVersion: number | null;
    attentionSince: Date | null;
    attentionAlertedAt: Date | null;
  },
  config: { ip: string; username: string; password: string },
  brandFor: () => Promise<PortalBrand>
): Promise<{
  filled: number;
  mapped: number;
  activated: number;
  missing: number;
  corrected: number;
  ended: number;
}> {
  const routerId = router.id;
  const users = await listHotspotUsers(config);
  if (!users.success || !users.data) {
    return { filled: 0, mapped: 0, activated: 0, missing: 0, corrected: 0, ended: 0 };
  }

  // Every expiry comment is the router's wall-clock time, so its offset is
  // read before any of them is (lib/router-clock.ts). Recorded, and the
  // owner told once if the clock itself is wrong.
  let clock = await readRouterClock(config);
  try {
    clock = await maintainRouterClock(tenantId, router, config, users.data, clock);
  } catch (error) {
    console.error(`[router-health] clock on ${routerId}:`, error);
  }
  // Untagged comments, in the customer's favour while autodetect chose the
  // zone: this tick corrects, ends and closes out before the rollout at its
  // end gets to repair the zone (2026-12-04, gex: read at +2 first, it cut
  // a plan short by an hour until the next tick).
  const clockOffset = clock ? untaggedReadOffset(clock) : router.clockOffsetMinutes ?? null;
  const parseExpiry = (comment: string | undefined) =>
    parseRouterExpiryComment(comment, clockOffset);

  // Generated codes first, so a code first used since the last tick already
  // has its voucher document when the plan map below is built from them.
  // Never allowed to fail the rest of the tick (docs/voucher-generation.md).
  let activated = 0;
  try {
    activated = await activateGeneratedCodes(
      tenantId,
      routerId,
      users.data,
      parseExpiry
    );
    await resumeStalledBatches(tenantId, routerId);
  } catch (error) {
    console.error(`[router-health] voucher generation on ${routerId}:`, error);
  }

  const locations = await db()
    .select({
      id: locationsTable.id,
      name: locationsTable.name,
      portalHtmlDirectory: locationsTable.portalHtmlDirectory,
      portalBrandSynced: locationsTable.portalBrandSynced,
      publicKey: locationsTable.publicKey,
    })
    .from(locationsTable)
    .where(and(eq(locationsTable.tenantId, tenantId), eq(locationsTable.routerId, routerId)))
    .orderBy(byteOrder(locationsTable.id));

  // Read at most once per router per tick, and only by whichever of the
  // two below needs it first. See `shouldCheckMissingLogins` for why the
  // second one does not always ask.
  let activeVouchers: Promise<ActiveVoucher[]> | null = null;
  const activeVouchersFor = () => (activeVouchers ??= readActiveVouchers(tenantId));

  const mapped = await writePlanMaps(
    tenantId,
    routerId,
    config,
    users.data,
    locations,
    brandFor,
    activeVouchersFor,
    clockOffset
  );
  const filled = await backfillExpiry(tenantId, users.data, clockOffset);

  // Stored expiries a timezone mistake moved, put back onto what this router
  // will enforce. Only against an offset read just now from a clock that is
  // right, or the correction would just be another guess.
  let corrected = 0;
  if (clock && !clockIsWrong(clock)) {
    try {
      corrected = await correctStoredExpiries(
        tenantId,
        users.data,
        locations,
        await activeVouchersFor(),
        clockOffset ?? clock.offsetMinutes
      );
    } catch (error) {
      console.error(`[router-health] expiry correction on ${routerId}:`, error);
    }
  }

  // A clamped login keeps any session it already had (lib/expiry-enforcement.ts).
  let ended = 0;
  try {
    ended = await endExpiredSessions(tenantId, config, users.data);
  } catch (error) {
    console.error(`[router-health] expired sessions on ${routerId}:`, error);
  }

  let missing = 0;
  if (shouldCheckMissingLogins(activeVouchers !== null, new Date())) {
    try {
      missing = await reportMissingLogins(
        tenantId,
        router.name,
        users.data,
        locations,
        await activeVouchersFor()
      );
    } catch (error) {
      console.error(`[router-health] missing logins on ${routerId}:`, error);
    }
  }

  // The page's "needs attention" count, so a router stuck above zero reaches
  // the platform before a tenant's screenshot does (lib/router-attention.ts).
  try {
    const now = new Date();
    const attention = await countRouterAttention(
      tenantId,
      locations.map((l) => l.id),
      users.data,
      { offsetMinutes: clockOffset, wrong: clockIsWrong(clock) },
      now
    );
    const next = attentionTransition(router, attention.count, now);
    await storeRouterAttention(tenantId, routerId, attention.count, next);
    if (next.alert && next.attentionSince) {
      await notifyPlatformRouterAttention({
        tenantId,
        routerName: router.name,
        locationId: locations[0]?.id ?? null,
        count: attention.count,
        samples: attention.samples,
        since: next.attentionSince,
      });
    }
  } catch (error) {
    console.error(`[router-health] attention count on ${routerId}:`, error);
  }

  // Once per router: the timezone-proof expiry scripts, the running
  // expiries tagged, the clock pinned (lib/expiry-scripts-rollout.ts).
  if (router.expiryScriptsVersion !== EXPIRY_SCRIPTS_VERSION) {
    try {
      const rollout = await upgradeRouterExpiry(tenantId, routerId, config, users.data, clock);
      if (rollout.profilesUpgraded || rollout.commentsTagged || rollout.clockPinned || rollout.done) {
        console.info(
          `[router-health] expiry scripts on ${routerId}: ${rollout.profilesUpgraded} profile(s), ` +
            `${rollout.commentsTagged} comment(s) tagged, clock ${rollout.clockPinned ? "pinned" : "unchanged"}, ` +
            (rollout.done ? "done" : "continuing next tick")
        );
      }
      if (rollout.errors.length > 0) {
        console.warn(`[router-health] expiry scripts on ${routerId}: ${rollout.errors.join("; ")}`);
      }
    } catch (error) {
      console.error(`[router-health] expiry scripts on ${routerId}:`, error);
    }
  }

  return { filled, mapped, activated, missing, corrected, ended };
}

/**
 * Keeps a router's clock right without anyone touching the router, then
 * stores the reading. Returns the clock as it stands after any fix, which is
 * what this tick's expiry reads must use.
 *
 * - **Wrong time** (more than 5 minutes out): NTP turned on and the clock
 *   set from ours, then read again. The owner is emailed only if it is
 *   still wrong after that, once per stretch (`clockProblemSince`).
 * - **Autodetect back on** after the router was upgraded (a reset, say):
 *   turned off again and the platform's zone set. Upgraded routers tag
 *   their expiries, so this moves nothing of ours; it is skipped only if it
 *   would bring forward an untagged expiry the tenant's own scripts wrote.
 * - **Zone changed** on a router not yet upgraded: emailed, because there it
 *   still moves running plans. On an upgraded router it moves nothing and
 *   is not mentioned.
 *
 * A failed read changes nothing; an unreachable clock is not a wrong one.
 */
async function maintainRouterClock(
  tenantId: string,
  router: {
    id: string;
    name: string;
    clockOffsetMinutes: number | null;
    clockProblemSince: Date | null;
    expiryScriptsVersion: number | null;
  },
  config: RouterConfig,
  users: HotspotUser[],
  initial: RouterClock | null
): Promise<RouterClock | null> {
  if (!initial) return null;
  let clock = initial;
  const upgraded = (router.expiryScriptsVersion ?? 0) >= EXPIRY_SCRIPTS_VERSION;

  if (clockIsWrong(clock)) {
    const ntp = await getRouterNtpClient(config);
    const servers = ntp.success && ntp.data && !Array.isArray(ntp.data) ? ntp.data.servers : null;
    await enableRouterNtp(config, servers ? null : DEFAULT_NTP_SERVERS);
    const set = await setRouterClock(
      config,
      routerClockFields(new Date(), clock.offsetMinutes, clock.isoDates)
    );
    if (set.success) {
      console.info(`[router-health] router ${router.id} clock was ${clock.skewSeconds}s out; set from ours`);
    }
    clock = (await readRouterClock(config)) ?? clock;
  }

  let pinned = false;
  if (upgraded && clock.zoneAutodetect === true) {
    const platformOffset = zoneOffsetMinutes(DISPLAY_TIME_ZONE);
    const untagged = commentsToTag(users, new Set(users.map((u) => u.profile)), clock.offsetMinutes, new Date()).length;
    if (platformOffset !== null && !(untagged > 0 && platformOffset > clock.offsetMinutes)) {
      pinned = (await pinRouterTimeZone(config, DISPLAY_TIME_ZONE)).success;
      if (pinned) clock = (await readRouterClock(config)) ?? clock;
    }
  }

  const wrong = clockIsWrong(clock);
  const wentWrong = wrong && !router.clockProblemSince;
  const zoneChanged =
    !upgraded &&
    router.clockOffsetMinutes !== null &&
    router.clockOffsetMinutes !== clock.offsetMinutes;

  await db()
    .update(routersTable)
    .set({
      clockOffsetMinutes: clock.offsetMinutes,
      clockSkewSeconds: clock.skewSeconds,
      clockCheckedAt: clock.readAt,
      clockProblemSince: wrong ? router.clockProblemSince ?? new Date() : null,
    })
    .where(and(eq(routersTable.tenantId, tenantId), eq(routersTable.id, router.id)));

  if (wentWrong || zoneChanged) {
    console.warn(
      `[router-health] router ${router.id} clock: skew ${clock.skewSeconds}s, offset ${router.clockOffsetMinutes} -> ${clock.offsetMinutes}`
    );
    await notifyRouterClock({
      tenantId,
      routerName: router.name,
      clock,
      previousOffsetMinutes: zoneChanged ? router.clockOffsetMinutes : null,
    });
  }
  return clock;
}

/** See `expiryCorrections` in lib/expiry-enforcement.ts. */
async function correctStoredExpiries(
  tenantId: string,
  users: HotspotUser[],
  locations: LocationOnRouter[],
  active: ActiveVoucher[],
  offsetMinutes: number
): Promise<number> {
  const routerExpiry = new Map<string, Date>();
  for (const u of users) {
    const expiry = parseRouterExpiryComment(u.comment, offsetMinutes);
    if (expiry && u.name) routerExpiry.set(u.name, expiry);
  }
  const corrections = expiryCorrections(
    active,
    routerExpiry,
    new Set(locations.map((l) => l.id))
  );
  if (corrections.length === 0) return 0;

  await db().transaction(async (tx) => {
    for (const c of corrections) {
      // Only if nothing moved it meanwhile.
      await tx
        .update(vouchers)
        .set({ expiresAt: c.to })
        .where(
          and(
            eq(vouchers.tenantId, tenantId),
            eq(vouchers.id, c.id),
            eq(vouchers.status, "active"),
            eq(vouchers.expiresAt, c.from)
          )
        );
    }
  });
  console.info(
    `[router-health] corrected ${corrections.length} expiry date(s) for tenant ${tenantId}: ` +
      corrections
        .slice(0, 10)
        .map((c) => `${c.username} ${c.from.toISOString()} -> ${c.to.toISOString()}`)
        .join(", ")
  );
  return corrections.length;
}

/**
 * Whether this tick looks for missing logins on this router.
 *
 * Every tick when the active vouchers were read anyway, which is every
 * router with a portal installed (the plan map needs them). Otherwise once
 * an hour, on the tick in the first quarter of the hour: reading up to 500
 * vouchers every 15 minutes for a router that had no other reason to read
 * them is work spent on a check that is about hours, not minutes.
 */
function shouldCheckMissingLogins(alreadyRead: boolean, now: Date): boolean {
  return alreadyRead || now.getUTCMinutes() < 15;
}

/**
 * Stamps and emails the newly missing, clears the stamp on the restored.
 * Returns how many were newly found missing.
 */
async function reportMissingLogins(
  tenantId: string,
  routerName: string,
  users: HotspotUser[],
  locations: LocationOnRouter[],
  activeVouchers: ActiveVoucher[]
): Promise<number> {
  if (locations.length === 0) return 0;

  const views: MissingLoginView[] = activeVouchers.map((v) => ({
    id: v.id,
    username: v.username,
    locationId: v.locationId,
    status: v.status,
    createdAt: v.createdAt,
    routerUserReapedAt: v.routerUserReapedAt,
    routerUserMissingSince: v.routerUserMissingSince,
  }));

  const { newlyMissing, restored } = missingLoginChanges(
    views,
    new Set(users.map((user) => user.name).filter(Boolean)),
    new Set(locations.map((location) => location.id)),
    new Date()
  );

  if (newlyMissing.length === 0 && restored.length === 0) return 0;

  // Stamped before the email, so a send that throws cannot turn into the
  // same email every 15 minutes. sendEmail never throws (docs/emails.md),
  // and a missed email is the lesser failure of the two.
  const ids = (list: MissingLoginView[]) => list.map((v) => v.id);
  await db().transaction(async (tx) => {
    if (newlyMissing.length > 0) {
      await tx
        .update(vouchers)
        .set({ routerUserMissingSince: new Date() })
        .where(and(eq(vouchers.tenantId, tenantId), inArray(vouchers.id, ids(newlyMissing))));
    }
    if (restored.length > 0) {
      await tx
        .update(vouchers)
        .set({ routerUserMissingSince: null })
        .where(and(eq(vouchers.tenantId, tenantId), inArray(vouchers.id, ids(restored))));
    }
  });

  if (newlyMissing.length > 0) {
    // A router backs exactly one location (docs/locations-and-routers.md),
    // so the first is the one; the rest are a safety net for data that
    // predates the rule.
    const location = locations[0];
    await notifyLoginsMissing({
      tenantId,
      routerName,
      locationId: location.id,
      locationName: location.name,
      usernames: newlyMissing.map((view) => view.username),
    });
  }

  return newlyMissing.length;
}

/**
 * One map per installed portal directory on this router.
 *
 * Driven off `portalHtmlDirectory` rather than written blindly: a location
 * whose portal was never installed, or has been uninstalled, has no
 * directory of ours to write into, and creating one would leave a stray
 * file behind on a router we are meant to have left alone.
 */
async function writePlanMaps(
  tenantId: string,
  routerId: string,
  config: { ip: string; username: string; password: string },
  users: HotspotUser[],
  locations: LocationOnRouter[],
  brandFor: () => Promise<PortalBrand>,
  activeVouchersFor: () => Promise<ActiveVoucher[]>,
  clockOffset: number | null
): Promise<number> {
  const directories = new Set<string>();
  for (const location of locations) {
    if (location.portalHtmlDirectory) directories.add(location.portalHtmlDirectory);
  }
  if (directories.size === 0) return 0;

  // Branding, and the pages that read it, only where the location's
  // recorded key has fallen behind. Never allowed to stop the plan map
  // below, which is what customers' expiry dates depend on.
  try {
    await syncPortalBrands(config, tenantId, locations, await brandFor());
  } catch (error) {
    console.error(`[router-health] portal branding on ${routerId}:`, error);
  }

  const contents = buildPlanMap(
    await planEntriesFor(tenantId, users, await activeVouchersFor(), clockOffset)
  );

  let written = 0;
  for (const directory of directories) {
    const result = await writePortalFile(
      config,
      directory,
      PLAN_MAP_FILE,
      contents
    );
    if (result.success) written += 1;
  }
  return written;
}

/** The fields of a router's locations that router-health reads. */
interface LocationOnRouter {
  id: string;
  name: string;
  portalHtmlDirectory: string | null;
  portalBrandSynced: string | null;
  publicKey: string | null;
}

/** What router-health writes into a tenant's portals, and the key it is recorded under. */
interface PortalBrand {
  brandName: string;
  portalUrl: string | null;
  branding: EffectiveBranding | null;
  key: string;
}

/**
 * Rewrites brand.json and the two router pages in each portal directory
 * whose `portalBrandSynced` differs from the key, and records the key only
 * when every file landed. Two locations sharing a directory are written
 * once. See lib/portal-brand-sync.ts.
 */
async function syncPortalBrands(
  config: { ip: string; username: string; password: string },
  tenantId: string,
  locations: LocationOnRouter[],
  brand: PortalBrand
): Promise<void> {
  // Without it there is no shim to write, and pages without their shim
  // must not be recorded as in step.
  const portalUrl = brand.portalUrl;
  if (!portalUrl) return;
  const written = new Map<string, boolean>();

  for (const location of locations) {
    const directory = location.portalHtmlDirectory;
    if (!directory) continue;
    if (location.portalBrandSynced === brand.key) continue;

    // The shim names its location, so a write is only shared by locations
    // that would write the same one.
    const locationKey = locationLinkKey(location);
    const writeKey = `${directory}\n${locationKey}`;
    let ok = written.get(writeKey);
    if (ok === undefined) {
      const result = await writePortalBrand(config, directory, {
        ...brand,
        shim: { portalUrl, locationKey },
      });
      ok = result.success;
      written.set(writeKey, ok);
      if (!ok) {
        console.error(
          `[router-health] portal branding in ${directory}: ${result.errors.join("; ")}`
        );
      }
    }
    if (ok) {
      await db()
        .update(locationsTable)
        .set({ portalBrandSynced: brand.key })
        .where(and(eq(locationsTable.tenantId, tenantId), eq(locationsTable.id, location.id)));
    }
  }
}

/**
 * Only vouchers still holding a null `expiresAt` are looked at, so a router
 * full of long-settled users costs no writes at all.
 */
async function backfillExpiry(
  tenantId: string,
  users: HotspotUser[],
  clockOffset: number | null
): Promise<number> {
  const pending = await db()
    .select({ id: vouchers.id, username: vouchers.username })
    .from(vouchers)
    .where(and(eq(vouchers.tenantId, tenantId), eq(vouchers.status, "active"), isNull(vouchers.expiresAt)))
    .orderBy(byteOrder(vouchers.id))
    .limit(500);

  if (pending.length === 0) return 0;

  const expiryByName = new Map<string, Date>();
  for (const u of users) {
    const expiry = parseRouterExpiryComment(u.comment, clockOffset);
    if (expiry && u.name) expiryByName.set(u.name, expiry);
  }
  if (expiryByName.size === 0) return 0;

  const fills = pending.flatMap((v) => {
    const expiry = expiryByName.get(v.username);
    return expiry ? [{ id: v.id, expiry }] : [];
  });
  if (fills.length === 0) return 0;

  // One transaction, still only where the expiry is unset: a voucher given
  // one meanwhile keeps it.
  await db().transaction(async (tx) => {
    for (const f of fills) {
      await tx
        .update(vouchers)
        .set({ expiresAt: f.expiry })
        .where(and(eq(vouchers.tenantId, tenantId), eq(vouchers.id, f.id), isNull(vouchers.expiresAt)));
    }
  });
  return fills.length;
}

/* ------------------------------------------------------ job: voucher-expiry */

/** How far ahead of expiry the reminder goes out. */
const EXPIRY_WARNING_MS = 60 * 60 * 1000;

/**
 * Emails customers whose access runs out within the warning window.
 *
 * One query for the whole platform rather than one per tenant.
 */
async function runVoucherExpiry(): Promise<Omit<CronResult, "job" | "ms">> {
  const errors: string[] = [];
  const now = new Date();
  const until = new Date(now.getTime() + EXPIRY_WARNING_MS);
  let notified = 0;

  let due;
  try {
    // Sent once per voucher, so only those not yet told. Without this the
    // same customer is mailed on every tick for the whole hour before they
    // expire.
    due = await db()
      .select({
        id: vouchers.id,
        tenantId: vouchers.tenantId,
        userEmail: vouchers.userEmail,
        planName: vouchers.planName,
        expiresAt: vouchers.expiresAt,
      })
      .from(vouchers)
      .where(
        and(
          eq(vouchers.status, "active"),
          gte(vouchers.expiresAt, now),
          lte(vouchers.expiresAt, until),
          isNull(vouchers.expiryNotifiedAt)
        )
      )
      .orderBy(asc(vouchers.expiresAt))
      .limit(200);
  } catch (error) {
    return {
      ok: false,
      summary: { notified: 0 },
      errors: [`expiry query failed: ${String(error)}`],
    };
  }

  for (const voucher of due) {
    if (!voucher.userEmail || !voucher.expiresAt) continue;

    try {
      await notifyVoucherExpiring({
        tenantId: voucher.tenantId,
        customerEmail: voucher.userEmail,
        planName: voucher.planName ?? "",
        expiresAt: voucher.expiresAt,
      });
      await db()
        .update(vouchers)
        .set({ expiryNotifiedAt: new Date() })
        .where(and(eq(vouchers.tenantId, voucher.tenantId), eq(vouchers.id, voucher.id)));
      notified++;
    } catch (error) {
      errors.push(`voucher ${voucher.id}: ${String(error)}`);
    }
  }

  // Close out everything whose date has passed. Nothing else in the codebase
  // ever writes `status: "expired"` to a voucher, so without this every
  // voucher stays "active" forever: the crons sync the expiry *date* and not
  // the *status*. The visible symptom is the admin Users page reporting
  // "the platform and the router disagree about them" once per expired
  // voucher, growing by one with every plan that runs out.
  //
  // Decided on our own `expiresAt` rather than on the router's verdict,
  // because this is what the customer was sold and it holds even when the
  // router is unreachable. The separate drift warning for "past its expiry
  // date but still enabled on the router" is deliberately left alone: that
  // one is a real router-side failure to enforce, and marking the voucher
  // expired here must not hide it.
  let expired = 0;
  let closed: ClosedOut[] = [];
  try {
    // One statement, so all or nothing: a partial write would leave the
    // page reporting drift for whatever did not make it. No batch cap now,
    // so a backlog clears in one tick instead of 300 at a time.
    closed = await db()
      .update(vouchers)
      .set({ status: "expired", expiredAt: now })
      .where(and(eq(vouchers.status, "active"), lte(vouchers.expiresAt, now)))
      .returning({
        id: vouchers.id,
        tenantId: vouchers.tenantId,
        locationId: vouchers.locationId,
        username: vouchers.username,
      });
    expired = closed.length;
  } catch (error) {
    errors.push(`expiry close-out failed: ${String(error)}`);
  }

  // And end it on the router now, rather than when its sweeper next runs
  // (up to an hour for any plan of 12 hours or more), which also ends a
  // session the sweeper's clamp would leave open. lib/expiry-enforcement.ts.
  let clamped = 0;
  let sessionsEnded = 0;
  if (closed.length > 0) {
    const enforced = await enforceClosedOut(closed, errors);
    clamped = enforced.clamped;
    sessionsEnded = enforced.ended;
  }

  return { ok: errors.length === 0, summary: { notified, expired, clamped, sessionsEnded }, errors };
}


/* -------------------------------------------------- job: payment-reconcile */

/**
 * How long a charge is given to be fulfilled by the normal paths before this
 * job treats it as orphaned. Long enough that a slow browser or a retried
 * webhook is not fought with, short enough that a customer is not left
 * stranded for an hour.
 */
const FULFILMENT_GRACE_MS = 10 * 60 * 1000;

/** How far back to look. One pass covers a full day of missed webhooks. */
const RECONCILE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The last line of defence for "money arrived, nothing was delivered".
 *
 * Fulfilment has two paths already: the buyer's browser calling
 * /api/payment/verify, and Knomad Pay's `charge.succeeded` event. Both can
 * fail. The browser is on a captive portal mid bank-redirect; the event
 * depends on the gateway reaching us and on us being up when it does.
 *
 * So this asks Knomad Pay about every checkout of the last day, and fulfils
 * what was paid but never recorded. It exists because exactly this went
 * wrong once and nobody found out for a day: a 500 naira portal purchase
 * produced no voucher, no record and no email.
 *
 * Fulfils rather than merely alerting. The customer paid; the work is
 * idempotent; and a job that only reports would still leave someone waiting
 * for a human to read a log. Fulfilment sends the customer their voucher
 * email, and emails the owner if the router could not be programmed.
 */
async function runPaymentReconcile(): Promise<Omit<CronResult, "job" | "ms">> {
  const errors: string[] = [];
  let checked = 0;
  let orphaned = 0;
  let fulfilled = 0;
  let skippedCount = 0;

  // No list to page through: this app's own pending purchases of the window, each
  // asked of the gateway.
  if (knomadPayConfigured()) {
    try {
      const recent = await listRecentPendingPurchases(Date.now() - RECONCILE_WINDOW_MS);
      for (const pending of recent) {
        const verified = await verifyKnomadPayCharge(pending.reference);
        if (!verified.success || !verified.data) continue;
        if (Date.now() - new Date(verified.data.paidAt).getTime() < FULFILMENT_GRACE_MS) continue;
        checked += 1;
        const tally = { orphaned, fulfilled, skipped: skippedCount, errors };
        await recoverSale(
          {
            reference: pending.reference,
            planId: pending.planId,
            locationId: pending.locationId,
            tenantId: pending.tenantId,
            userId: pending.userId,
            email: pending.userEmail,
            deviceMac: pending.deviceMac,
            deviceIp: pending.deviceIp,
          },
          tally
        );
        ({ orphaned, fulfilled, skipped: skippedCount } = tally);
      }
    } catch (error) {
      errors.push(`knomad pay reconcile failed: ${String(error)}`);
    }
  }

  const billing = knomadPayConfigured() ? await reconcileBillingCharges(errors) : { applied: 0 };
  const payees = knomadPayConfigured() ? await makeMissingPayees(errors) : { made: 0 };

  // The provider's fee on recent sales, once Monnify has reported it (lib/sale-fees.ts).
  let feesRecorded = 0;
  let feesWaiting = 0;
  if (knomadPayConfigured()) {
    try {
      const fees = await recordSaleFees({
        since: new Date(Date.now() - SALE_FEE_WINDOW_MS),
        limit: SALE_FEE_CRON_LIMIT,
        paceMs: SALE_FEE_CRON_PACE_MS,
        apply: true,
      });
      feesRecorded = fees.recorded;
      feesWaiting = fees.waiting;
      errors.push(...fees.errors);
    } catch (error) {
      errors.push(`sale fees failed: ${String(error)}`);
    }
  }

  const ledgersPurged = await purgeExpiredLedgers(errors);

  return {
    ok: errors.length === 0,
    summary: {
      checked,
      orphaned,
      fulfilled,
      skipped: skippedCount,
      ledgersPurged,
      billingApplied: billing.applied,
      payeesMade: payees.made,
      saleFeesRecorded: feesRecorded,
      saleFeesWaiting: feesWaiting,
    },
    errors,
  };
}

/** A paid sale found by reconciliation. */
interface ReconciledSale {
  reference: string;
  planId: string;
  locationId: string;
  tenantId: string;
  userId: string | undefined;
  email: string | undefined;
  deviceMac: string | null;
  deviceIp: string | null;
}

interface ReconcileTally {
  orphaned: number;
  fulfilled: number;
  skipped: number;
  errors: string[];
}

/**
 * One paid sale: fulfilled unless it already was, was set aside, or is under review.
 */
/** How far back unreported billing payments are looked for: a few days of retries. */
const BILLING_RECONCILE_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
/** A paid signup still unclaimed after this has lost its browser: someone must look. */
const SIGNUP_CLAIM_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Payments to the platform (plan periods, addons) that were paid but never reported
 * back by the dashboard: applied here, the same way and only once (lib/billing-charges.ts).
 *
 * A signup's payment is not applied here: it creates a tenant, which needs the form the
 * owner filled in. One paid and still unclaimed after a day is reported, for someone to
 * finish the signup or refund it.
 */
async function reconcileBillingCharges(errors: string[]): Promise<{ applied: number }> {
  let applied = 0;
  try {
    const pending = await listPendingBillingCharges(Date.now() - BILLING_RECONCILE_WINDOW_MS);
    for (const charge of pending) {
      if (charge.kind === "signup" && Date.now() - charge.createdAt.getTime() < SIGNUP_CLAIM_GRACE_MS) continue;
      const result = await confirmBillingCharge(charge.reference);
      if (result.state === "applied") applied += 1;
      else if (result.state === "paid") {
        errors.push(`signup payment ${charge.reference} (${charge.email}) is paid but no business was created: finish it or refund it`);
      } else if (result.state === "refused") {
        errors.push(`billing payment ${charge.reference}: ${result.error}`);
      }
    }
  } catch (error) {
    errors.push(`billing reconcile failed: ${String(error)}`);
  }
  return { applied };
}

/**
 * Tenants on Knomad Pay with no payee yet: made here from their bank details, so a
 * signup whose payee could not be made at the time (Monnify unreachable, or not yet
 * allowing sub-accounts) starts selling once it can. Until then their sales are refused.
 * What needs a person (a bank that cannot be matched, a name that does not agree) is
 * reported; a provider that is unavailable is simply tried again next run.
 */
async function makeMissingPayees(errors: string[]): Promise<{ made: number }> {
  let made = 0;
  try {
    const rows = await db()
      .select()
      .from(tenants)
      .where(and(eq(tenants.paymentGateway, "knomadpay"), isNull(tenants.knomadPayeeReference)))
      .orderBy(byteOrder(tenants.id));
    for (const t of rows) {
      const outcome = await ensureTenantPayee({
        id: t.id,
        businessName: t.businessName,
        ownerEmail: t.ownerEmail,
        bankName: t.bankName,
        bankCode: t.bankCode,
        accountNumber: t.accountNumber,
        accountName: t.accountName,
        knomadPayeeReference: null,
      });
      if (outcome.kind === "ready") {
        if (outcome.created) made += 1;
      } else if (outcome.kind !== "unavailable") {
        errors.push(`tenant ${t.slug}: no payee, ${outcome.kind}${"detail" in outcome ? ` (${outcome.detail})` : ""}`);
      }
    }
  } catch (error) {
    errors.push(`payee pass failed: ${String(error)}`);
  }
  return { made };
}

async function recoverSale(sale: ReconciledSale, tally: ReconcileTally): Promise<void> {
  const { reference, planId, locationId, tenantId } = sale;
  try {
      const [existing] = await db()
        .select({ id: payments.id })
        .from(payments)
        .where(and(eq(payments.tenantId, tenantId), eq(payments.reference, reference)))
        .limit(1);
      if (existing) return;

      tally.orphaned += 1;

      // Deliberately left unfulfilled by a human: a refund, a chargeback, a
      // test charge, or a case already settled off-platform. Without this the
      // job would "helpfully" issue a voucher for something somebody decided
      // not to honour, and would do it again on every tick.
      const [skipped] = await db()
        .select({ reference: reconcileSkips.reference })
        .from(reconcileSkips)
        .where(eq(reconcileSkips.reference, reference));
      if (skipped) {
        tally.skipped += 1;
        return;
      }

      // Already recorded as paid-but-not-fulfillable, and already emailed
      // to the platform. Retrying it every tick would change nothing.
      const [underReview] = await db()
        .select({ reference: paymentReviews.reference })
        .from(paymentReviews)
        .where(eq(paymentReviews.reference, reference));
      if (underReview) {
        tally.skipped += 1;
        return;
      }

      const email = sale.email;
      const buyer = await resolveBuyer(sale.userId, email);
      if (!buyer) {
        // Deliberately loud and deliberately not fatal: this is real money
        // with no account to attach it to, and it needs a human.
        tally.errors.push(
          `${reference}: paid by ${email ?? "unknown"} with no matching account`
        );
        return;
      }

      const result = await fulfilVoucherPurchase({
        reference,
        planId,
        locationId,
        tenantId,
        deviceMac: sale.deviceMac,
        deviceIp: sale.deviceIp,
        buyer,
      });

      if (result.ok && result.outcome === "in_progress") {
        // Being worked on right now by the browser or the webhook. A
        // stalled one is resumed on a later tick, once its lease lapses.
        tally.skipped += 1;
      } else if (result.ok) {
        tally.fulfilled += 1;
        console.warn(
          `[reconcile] recovered unfulfilled payment ${reference} ` +
            `(${result.outcome}) for tenant ${tenantId}`
        );
      } else {
        tally.errors.push(`${reference}: ${result.error}`);
      }
  } catch (error) {
    tally.errors.push(`${reference}: ${String(error)}`);
  }
}

/**
 * Deletes fulfilment ledgers past their `deleteAt`.
 *
 * A ledger holds the voucher password it provisioned, so keeping every one
 * forever would leave a second copy of every password ever sold. Payments
 * are the permanent record and are never touched here.
 *
 * Lives in this job because it is the one already registered and running
 * every 15 minutes, so the cleanup needed no new cron-job.org entry.
 *
 * A failure is reported, not fatal: it must never stand between a customer
 * and an unfulfilled charge above.
 */
async function purgeExpiredLedgers(errors: string[]): Promise<number> {
  let purged = 0;
  // Pending purchases age out the same way: kept to reconcile against, then
  // dropped. Each table on its own, so one failing does not stop the rest.
  const now = new Date();
  for (const [name, table] of [
    ["fulfilments", fulfilments],
    ["pendingPurchases", pendingPurchases],
    ["hookCalls", hookCalls],
    ["hookLinkStates", hookLinkStates],
    ["webhookEvents", webhookEvents],
    ["webhookDeliveries", webhookDeliveries],
  ] as const) {
    try {
      const gone = await db()
        .delete(table)
        .where(lte(table.deleteAt, now))
        .returning({ at: table.deleteAt });
      purged += gone.length;
    } catch (error) {
      errors.push(`${name} purge failed: ${String(error)}`);
    }
  }
  return purged;
}

/** Same resolution the webhook uses: metadata first, then the charged email. */
const resolveBuyer = resolveSaleBuyer;


/* ------------------------------------------------------- job: sales-digest */


/**
 * Yesterday's sales, one email per tenant.
 *
 * The quiet alternative to `owner.voucher_sold`, which fires on every single
 * sale. A location selling thirty vouchers a day sends thirty emails, the
 * owner mutes the sender, and the failure alerts that share that address go
 * with it. Both exist; which one actually sends is decided by whichever has
 * a Mailtrap template ID configured at /superadmin/emails.
 *
 * Sent only for a day that had at least one sale. A daily "you sold nothing"
 * email is itself a reason to mute us.
 */

/** "19 vouchers, ₦47,500.00", the value half of a digest breakdown row. */
function salesSummary(count: number, grossKobo: number): string {
  return `${count} voucher${count === 1 ? "" : "s"}, ${formatNaira(grossKobo)}`;
}

async function runSalesDigest(): Promise<Omit<CronResult, "job" | "ms">> {
  const errors: string[] = [];
  let tenantsWithSales = 0;
  let sent = 0;

  // Yesterday in full, in the server's timezone. Deliberately a closed window
  // rather than "the last 24 hours": a digest that overlaps itself would
  // count the same sale twice if the job ever ran late or twice.
  // Yesterday in Lagos, not on the VPS's UTC clock - a digest headed
  // "Thursday" should cover the day its readers lived through.
  const end = startOfTodayInDisplayZone();
  const start = new Date(end.getTime() - 24 * 60 * 60 * 1000);
  const dayFormat: Intl.DateTimeFormatOptions = {
    weekday: "long",
    day: "numeric",
    month: "long",
    // The VPS runs UTC, so without this the digest names the day in a
    // timezone no reader of it lives in.
    timeZone: DISPLAY_TIME_ZONE,
  };
  const period = start.toLocaleDateString("en-GB", dayFormat);

  // Platform-wide accumulators, filled by the same loop rather than a second
  // pass: the tenant list and their payments are already in hand, and
  // querying twice to send two emails about the same day would be wasteful.
  let platformVouchers = 0;
  let platformGross = 0;
  let platformRevenue = 0;
  const platformRows: Array<{ name: string; count: number; gross: number }> = [];
  const attention: [string, string][] = [];

  for (const tenant of await activeTenants()) {
    try {
      const sales = await db()
        .select({
          amount: payments.amount,
          tenantShareKobo: payments.tenantShareKobo,
          platformShareKobo: payments.platformShareKobo,
          payeeReference: payments.payeeReference,
          tenantFeeKobo: payments.tenantFeeKobo,
          locationName: payments.locationName,
        })
        .from(payments)
        .where(
          and(
            eq(payments.tenantId, tenant.id),
            eq(payments.status, "success"),
            gte(payments.createdAt, start),
            lt(payments.createdAt, end)
          )
        );

      if (sales.length === 0) continue;
      tenantsWithSales += 1;

      let gross = 0;
      // Null once any sale in the period had an unknown split. A total that
      // silently omits a sale is worse than no total: it reads as exact.
      let share: number | null = 0;
      const byLocation = new Map<string, { count: number; gross: number }>();

      for (const sale of sales) {
        const amount = Number(sale.amount) || 0;
        gross += amount;

        if (share !== null) {
          // After the provider's fee where the tenant bears it; a fee still
          // unreported leaves their share as it was split (lib/sale-fees.ts).
          const s = sale.payeeReference ? saleNet({ ...sale, amount }).netKobo : sale.tenantShareKobo;
          if (typeof s === "number") share += s;
          else share = null;
        }

        const name = sale.locationName || "Unknown location";
        const row = byLocation.get(name) ?? { count: 0, gross: 0 };
        row.count += 1;
        row.gross += amount;
        byLocation.set(name, row);
      }

      // One row per location in the email. Pairs, not one joined string:
      // the template's list block renders each as its own escaped row,
      // since location names are tenant-controlled.
      const locationBreakdown: [string, string][] = [...byLocation.entries()]
        .sort((a, b) => b[1].gross - a[1].gross)
        .map(([name, row]) => [name, salesSummary(row.count, row.gross)]);

      platformVouchers += sales.length;
      platformGross += gross;
      for (const sale of sales) {
        const p = sale.platformShareKobo;
        if (typeof p === "number") platformRevenue += p;
      }
      platformRows.push({
        name: tenant.businessName,
        count: sales.length,
        gross,
      });

      await notifyOwnerSalesDigest({
        tenantId: tenant.id,
        period,
        voucherCount: sales.length,
        grossKobo: gross,
        tenantShareKobo: share,
        locationBreakdown,
      });
      sent += 1;
    } catch (error) {
      errors.push(`tenant ${tenant.id}: ${String(error)}`);
    }
  }

  // The half that matters: everything still broken as of this morning. Each
  // of these is a thing that stays broken until a person looks at it.
  // A failed scan must never render as "Nothing needs attention". Saying all
  // is well when we could not check is the exact failure this email exists to
  // prevent, and it is the most believable kind of lie: it looks like good
  // news. Report the failure in the email itself, not only in the job log.
  let attentionFailed = false;
  try {
    attention.push(...(await platformAttention()));
  } catch (error) {
    attentionFailed = true;
    errors.push(`attention scan: ${String(error)}`);
  }

  try {
    await notifyPlatformDailyDigest({
      period,
      voucherCount: platformVouchers,
      grossKobo: platformGross,
      platformRevenueKobo: platformRevenue,
      tenantCount: platformRows.length,
      tenantBreakdown: platformRows
        .sort((a, b) => b.gross - a.gross)
        .map((r): [string, string] => [r.name, salesSummary(r.count, r.gross)]),
      attention: attentionFailed
        ? "Could not be checked - the scan failed. Check the superadmin dashboard directly."
        : attention,
    });
  } catch (error) {
    errors.push(`platform digest: ${String(error)}`);
  }

  // The dashboards' stored days (lib/stats-rollup.ts). Here because this is
  // the job that already runs once a day just after the day ends, and after
  // the emails so a slow rollup never delays them. Suspended tenants too:
  // one suspended this morning still sold yesterday, and the platform's
  // daily total is the sum of the tenants'.
  let statsTenants = 0;
  try {
    const rollup = await runStatsRollup(await sellingTenantIds());
    statsTenants = rollup.tenants;
    errors.push(...rollup.errors);
  } catch (error) {
    errors.push(`stats rollup: ${String(error)}`);
  }

  return {
    ok: errors.length === 0,
    summary: {
      tenantsWithSales,
      sent,
      platformVouchers,
      needsAttention: attention.length,
      statsTenants,
    },
    errors,
  };
}

/** Every tenant that can have sold anything: not still onboarding. */
async function sellingTenantIds(): Promise<string[]> {
  const rows = await db()
    .select({ id: tenants.id })
    .from(tenants)
    .where(inArray(tenants.status, ["active", "suspended"]))
    .orderBy(byteOrder(tenants.id));
  return rows.map((r) => r.id);
}

/**
 * What is currently wrong across the platform.
 *
 * Counts rather than lists: a digest is a prompt to go and look, not the
 * place to resolve anything. Each `[what, count]` pair is one row of the
 * email, and names where to look. Each is a count, never a listing.
 */
async function platformAttention(): Promise<[string, string][]> {
  const out: [string, string][] = [];

  const countWhere = async (table: typeof vouchers | typeof routersTable | typeof tenants, status: string) =>
    (await db().select({ n: sql<number>`count(*)`.mapWith(Number) }).from(table).where(eq(table.status, status)))[0].n;

  const failed = await countWhere(vouchers, "failed");
  if (failed > 0) {
    out.push([`Voucher${failed === 1 ? "" : "s"} failed on the router`, String(failed)]);
  }

  const offline = await countWhere(routersTable, "offline");
  if (offline > 0) {
    out.push([`Router${offline === 1 ? "" : "s"} offline`, String(offline)]);
  }

  const n = await countWhere(tenants, "suspended");
  if (n > 0) out.push([`Tenant${n === 1 ? "" : "s"} suspended`, String(n)]);

  // Routers: clock wrong, rows needing attention for over an hour, and
  // routers online but not yet on the current expiry scripts (a rollout
  // that keeps failing is otherwise silent). docs/cron-jobs.md.
  const [routerTally] = await db()
    .select({
      clockWrong: sql<number>`count(*) filter (where ${routersTable.clockProblemSince} is not null)`.mapWith(Number),
      attention: sql<number>`count(*) filter (where ${routersTable.attentionSince} < now() - interval '1 hour')`.mapWith(Number),
      notUpgraded: sql<number>`count(*) filter (where ${routersTable.status} = 'online' and coalesce(${routersTable.expiryScriptsVersion}, 0) < ${EXPIRY_SCRIPTS_VERSION})`.mapWith(Number),
    })
    .from(routersTable)
    .where(eq(routersTable.active, true));
  const plural = (k: number) => (k === 1 ? "" : "s");

  // The payment fee rate against what Monnify actually charged (lib/sale-fees.ts):
  // tenants who bear the fee are charged the rate, so a rate gone stale over- or
  // under-charges them without anything else noticing. Only on enough sales to mean it.
  const drift = await recentFeeRateDrift((await getPlatformConfig()).processingFeePassthrough);
  if (drift && drift.sales >= FEE_RATE_MIN_SALES && Math.abs(drift.driftPercent) > FEE_RATE_TOLERANCE_PERCENT) {
    out.push([
      `Payment fee rate ${drift.driftPercent > 0 ? "above" : "below"} Monnify's fees by ${Math.abs(drift.driftPercent).toFixed(0)}% (last 30 days, ${drift.sales} sales; npm run sale-fees:report)`,
      `${formatNaira(drift.rateKobo)} vs ${formatNaira(drift.actualKobo)}`,
    ]);
  }

  if (routerTally.clockWrong > 0) {
    out.push([`Router${plural(routerTally.clockWrong)} with a wrong clock`, String(routerTally.clockWrong)]);
  }
  if (routerTally.attention > 0) {
    out.push([`Router${plural(routerTally.attention)} needing attention for over an hour`, String(routerTally.attention)]);
  }
  if (routerTally.notUpgraded > 0) {
    out.push([`Router${plural(routerTally.notUpgraded)} not on the current expiry scripts`, String(routerTally.notUpgraded)]);
  }

  return out;
}

/* ---------------------------------------------------------------- dispatch */

/**
 * Tells an owner their waived plan fee is coming back, before and after it
 * does.
 *
 * This is the only thing that says so before it happens, which matters more
 * than it used to: a waiver closing now starts a grace window, and when that
 * runs out new voucher sales stop (lib/billing-lock.ts). The warning email
 * is the tenant's one chance to act before trading is interrupted, so this
 * job not being registered at cron-job.org is no longer only a silence
 * problem - it is a tenant finding out by a sale failing.
 *
 * Reads the waivers that could need an email: not revoked, with an end date
 * no further off than the warning window, and one of the two not yet sent.
 *
 * Both sends are stamped on the waiver so each goes once rather than on
 * every tick, the same way `expiryNotifiedAt` works above.
 */
async function runPlanFeeDue(): Promise<Omit<CronResult, "job" | "ms">> {
  const now = new Date();
  const warnFrom = new Date(now.getTime() + PLAN_FEE_WARNING_MS);

  let warned = 0;
  let due = 0;
  let locked = 0;
  const errors: string[] = [];

  // First, so every email below is worked out on the plan the tenant is
  // really on. Booked moves are applied whenever anything reads the billing
  // state; this catches the tenants nobody has looked at since theirs came due.
  let planChanges = 0;
  try {
    planChanges = await applyDueScheduledPlanChanges(now, errors);
  } catch (error) {
    errors.push(`scheduled plan changes: ${String(error)}`);
  }

  // Revoked waivers are history. A waiver with no end date never closes,
  // so there is nothing to warn about.
  const waivers = await db()
    .select()
    .from(feeWaivers)
    .where(and(isNull(feeWaivers.revokedAt), isNotNull(feeWaivers.endsAt), lte(feeWaivers.endsAt, warnFrom)))
    .orderBy(asc(feeWaivers.endsAt));

  for (const data of waivers) {
    const { tenantId } = data;
    const endsAt = data.endsAt!;
    const stamp = (values: { endingNotifiedAt?: Date; dueNotifiedAt?: Date }) =>
      db().update(feeWaivers).set(values).where(eq(feeWaivers.id, data.id));

    try {
      if (endsAt > now && endsAt <= warnFrom && !data.endingNotifiedAt) {
        // Not to a tenant who has already paid for the time after it (prepaid during
        // a trial): nothing comes due when it closes.
        const state = await getPlanFeeState(tenantId, now);
        const prepaid = state?.paidThrough && state.paidThrough.getTime() > endsAt.getTime();
        if (!prepaid) {
          await notifyPlanFeeEnding({ tenantId, endsAt });
          warned++;
        }
        await stamp({ endingNotifiedAt: new Date() });
        continue;
      }

      if (endsAt <= now && !data.dueNotifiedAt) {
        // Re-resolved rather than assumed. Another waiver may already cover
        // this tenant, they may have moved to a free plan since, or they
        // may have paid already - and an email saying they owe money when
        // they do not is worse than none at all.
        const state = await getPlanFeeState(tenantId, now);
        if (state?.status === "payment-due") {
          // The deadline comes from the same state that enforces it, so the
          // date in the email and the date sales actually stop cannot drift.
          await notifyPlanFeeDue(tenantId, state.locksAt);
          due++;
        }
        await stamp({ dueNotifiedAt: new Date() });
      }
    } catch (error) {
      errors.push(`waiver ${data.id}: ${String(error)}`);
    }
  }

  // Each pass is caught on its own. A query that throws (a missing index did,
  // for days) must not take the lock emails down with it: those are the only
  // warning before a tenant stops trading.
  let addonsWarned = 0;
  try {
    const periods = await notifyPaidPeriods(now, errors);
    warned += periods.warned;
    due += periods.due;
  } catch (error) {
    errors.push(`paid periods: ${String(error)}`);
  }
  try {
    addonsWarned = await notifyAddonRenewals(now, errors);
  } catch (error) {
    errors.push(`addon renewals: ${String(error)}`);
  }
  try {
    locked = await notifyNewlyLockedTenants(now, errors);
  } catch (error) {
    errors.push(`newly locked: ${String(error)}`);
  }
  // Last month's overflow statements, for any not yet sent (lib/overflow-statement.ts).
  let overflowStatements = 0;
  try {
    overflowStatements = await sendDueOverflowStatements(now, errors);
  } catch (error) {
    errors.push(`overflow statements: ${String(error)}`);
  }

  return {
    ok: errors.length === 0,
    summary: { warned, due, locked, addonsWarned, planChanges, overflowStatements },
    errors,
  };
}

/**
 * Applies every booked plan change that has come due (lib/plan-change-apply.ts).
 * A tenant with nothing booked has no `scheduledPlanChange` and is not read.
 */
async function applyDueScheduledPlanChanges(now: Date, errors: string[]): Promise<number> {
  let applied = 0;
  const rows = await db()
    .select({ id: tenants.id })
    .from(tenants)
    .where(
      and(
        isNotNull(tenants.scheduledPlanChange),
        sql`(${tenants.scheduledPlanChange}->>'effectiveAt')::timestamptz <= ${now.toISOString()}::timestamptz`
      )
    )
    .orderBy(byteOrder(tenants.id));
  for (const { id } of rows) {
    try {
      if (await applyDueScheduledPlanChange(id, now)) applied++;
    } catch (error) {
      errors.push(`plan change ${id}: ${String(error)}`);
    }
  }
  return applied;
}

/**
 * The same two emails as for a waiver, for a paid month: nothing renews by itself, so a
 * month running out is the fee coming due. "Due soon" a few days before
 * `nextBillingDate`, "now due" once it has passed and the fee is owed.
 *
 * Stamped with the date they were sent for (`planPeriodEndingNotifiedFor`,
 * `planPeriodDueNotifiedFor`), so each period is announced once and a payment, which
 * moves the date, re-arms both without anything having to clear them.
 */
async function notifyPaidPeriods(now: Date, errors: string[]): Promise<{ warned: number; due: number }> {
  let warned = 0;
  let due = 0;
  const warnFrom = new Date(now.getTime() + PLAN_FEE_WARNING_MS);
  const rows = await db()
    .select({
      id: tenants.id,
      status: tenants.status,
      nextBillingDate: tenants.nextBillingDate,
      planPeriodEndingNotifiedFor: tenants.planPeriodEndingNotifiedFor,
      planPeriodDueNotifiedFor: tenants.planPeriodDueNotifiedFor,
    })
    .from(tenants)
    .where(lte(tenants.nextBillingDate, warnFrom))
    .orderBy(byteOrder(tenants.id));
  for (const t of rows) {
    const paidThrough = t.nextBillingDate;
    if (!paidThrough || t.status === "suspended") continue;
    const stamp = paidThrough.getTime();
    const doc = { id: t.id };
    const mark = (values: { planPeriodEndingNotifiedFor?: number; planPeriodDueNotifiedFor?: number }) =>
      db().update(tenants).set(values).where(eq(tenants.id, t.id));
    try {
      if (paidThrough > now && t.planPeriodEndingNotifiedFor !== stamp) {
        const state = await getPlanFeeState(doc.id, now);
        // Only a tenant actually paying: free plans and waivers have nothing coming due.
        if (state?.status === "paid") {
          await notifyPlanFeeEnding({ tenantId: doc.id, endsAt: paidThrough });
          warned++;
        }
        await mark({ planPeriodEndingNotifiedFor: stamp });
      } else if (paidThrough <= now && t.planPeriodDueNotifiedFor !== stamp) {
        const state = await getPlanFeeState(doc.id, now);
        if (state?.status === "payment-due") {
          await notifyPlanFeeDue(doc.id, state.locksAt);
          due++;
        }
        await mark({ planPeriodDueNotifiedFor: stamp });
      }
    } catch (error) {
      errors.push(`tenant ${doc.id}: ${String(error)}`);
    }
  }
  return { warned, due };
}

/**
 * A few days before a paid addon period runs out, the owner is told, with the price of
 * the next one. Once per period: stamped with the end date it was sent for.
 */
async function notifyAddonRenewals(now: Date, errors: string[]): Promise<number> {
  let sent = 0;
  const warnFrom = new Date(now.getTime() + PLAN_FEE_WARNING_MS);
  const rows = await db()
    .select()
    .from(entitlements)
    .where(
      and(
        gt(entitlements.currentPeriodEnd, now),
        lte(entitlements.currentPeriodEnd, warnFrom),
        eq(entitlements.source, "purchase"),
        eq(entitlements.pricingModel, "subscription")
      )
    );
  for (const e of rows) {
    const endsAt = e.currentPeriodEnd!;
    const { tenantId, addonKey } = e;
    if (e.renewalNotifiedFor === endsAt.getTime()) continue;
    try {
      const addon = await readAddon(addonKey);
      if (addon?.active) {
        await notifyAddonRenewalDue({ tenantId, addonName: addon.name, amountKobo: addon.amount, endsAt });
        sent++;
      }
      await db()
        .update(entitlements)
        .set({ renewalNotifiedFor: endsAt.getTime() })
        .where(and(eq(entitlements.tenantId, tenantId), eq(entitlements.addonKey, addonKey)));
    } catch (error) {
      errors.push(`entitlement ${tenantId}/${addonKey}: ${String(error)}`);
    }
  }
  return sent;
}

/**
 * Tells the owners whose grace window has just closed that sales have
 * stopped.
 *
 * ## Why this is a tenant scan and not another pass over waivers
 *
 * The loop above walks `feeWaivers`, which only ever sees tenants who had
 * one. A tenant who simply cancelled their subscription has no waiver
 * document at all, so that loop has never known they exist - which did not
 * matter when an unpaid fee gated nothing, and matters a great deal now that
 * it stops them trading. Locking somebody silently because their lapse took
 * the wrong shape is the worst version of this feature.
 *
 * ## The stamp
 *
 * `planFeeLockNotifiedAt` on the tenant row, so this sends once per
 * lapse rather than daily. Every path that can clear a lock clears the stamp
 * too (see `clearPlanFeeLockNotice`), so a tenant who pays, lapses again six
 * months later and locks again is told again.
 *
 * ## Cost
 *
 * The tenants not yet told and not suspended, then the plan-fee resolution
 * for each, once a day. If the tenant count ever makes this uncomfortable,
 * the right fix is narrowing the query on the fields that decide it, not a
 * silent lock.
 */
async function notifyNewlyLockedTenants(
  now: Date,
  errors: string[]
): Promise<number> {
  let sent = 0;

  // Already told about this lapse (cleared when they pay), and suspended
  // tenants, are left out. A suspended tenant is dark for an entirely
  // different reason and has already had `owner.account_suspended`. Two
  // emails about two kinds of "you are switched off" would read as one
  // confused message.
  const rows = await db()
    .select({ id: tenants.id })
    .from(tenants)
    .where(and(isNull(tenants.planFeeLockNotifiedAt), sql`${tenants.status} <> 'suspended'`))
    .orderBy(byteOrder(tenants.id));

  for (const doc of rows) {
    try {
      const state = await getPlanFeeState(doc.id, now);
      if (!state?.locked) continue;

      await notifyPlanFeeLocked(doc.id, state.locksAt ?? now);
      await db().update(tenants).set({ planFeeLockNotifiedAt: new Date() }).where(eq(tenants.id, doc.id));
      sent++;
    } catch (error) {
      errors.push(`tenant ${doc.id}: ${String(error)}`);
    }
  }

  return sent;
}

/* ------------------------------------------------------ job: voucher-reap */

/**
 * How long an expired voucher's router user is left alone before it is
 * deleted.
 *
 * Two weeks, and not shorter. A customer who comes back the week after
 * their plan ran out and buys the same thing again has their old user
 * revived in place, keeping the username they chose and, where they chose
 * one, not having to learn a new code at all (lib/mikrotik.ts,
 * reviveHotspotUser). Reaping sooner would throw that away to save a row.
 * It is also a grace period against our own mistakes: a voucher wrongly
 * closed out has a fortnight to be noticed before the evidence on the
 * router is gone.
 */
const REAP_AFTER_MS = 14 * 24 * 60 * 60 * 1000;

/** Deletions per run. The bound that keeps this inside rule 1. */
const REAP_LIMIT = 100;

/** Vouchers examined per run, the database half of the same bound. */
const REAP_SCAN_LIMIT = 300;

/** The `cron_state` row that holds the reap's cursor and retry list. */
const REAP_CURSOR = "voucher-reap";

/**
 * Deletes the hotspot users of long-expired vouchers from the routers.
 *
 * ## Why this job exists
 *
 * Nothing ever removed a user from a router. Every sale created one and
 * every expiry left it there, disabled, forever - which is how a hotspot
 * that has been running for a year ends up with thousands of dead logins,
 * most of a RouterOS user list being rubbish, and the admin Users page
 * taking longer to load every month. Renewing in place
 * (lib/voucher-renewal.ts) slows that growth for repeat customers; this is
 * what bounds it for everyone else.
 *
 * ## The guardrail
 *
 * **A router user with no voucher behind it is never touched.** Those are
 * the tenant's own, made by hand in Winbox, often years before this app
 * existed and often the ones keeping their own family online. The
 * reconciliation view at /admin/users exists to show them, not to clean
 * them up, and an automated delete that guessed wrong here would be
 * unrecoverable. So this job is driven entirely from voucher documents: it
 * starts from a voucher we sold, and deletes the one user that voucher
 * names.
 *
 * ## Why a cursor rather than a filter
 *
 * A reaped voucher still matches "expired and old", so a plain query would
 * return the same already-done rows on every pass and never reach new
 * ones. Marking the document is not enough to keep it out of the query
 * either: Firestore cannot match a field that older documents do not have.
 *
 * So the job keeps a high-water mark - the `expiresAt` of the last voucher
 * it looked at - and each run takes the next slice above it. The mark
 * trails real time by at least REAP_AFTER_MS, so a voucher whose
 * `expiresAt` is backfilled late by router-health still lands well above it
 * and is not skipped.
 */
/* -------------------------------------------------- job: webhook-deliver */

/**
 * Retries tenants' webhook deliveries that are due (lib/webhooks.ts).
 *
 * Every first attempt is made straight after the event, in the request
 * that caused it; this is everything after that, on the backoff schedule in
 * lib/webhook-events.ts. Bounded to 50 deliveries and about 45 seconds a
 * tick, so a backlog drains over several ticks rather than overrunning one.
 * One tenant's dead server is just one failed delivery among many.
 */
async function runWebhookDeliver(): Promise<Omit<CronResult, "job" | "ms">> {
  const { attempted, succeeded, errors } = await runDueDeliveries();
  return {
    ok: errors.length === 0,
    summary: { attempted, succeeded, failed: attempted - succeeded },
    errors,
  };
}

/**
 * Every voucher that shares a username with something in this batch.
 *
 * Keyed `tenantId/username`, which is safe as a key because a username is
 * either eight of our own alphanumerics or a validated handle plus suffix
 * (lib/voucher-credentials.ts) - no slashes in either.
 *
 * One query per thirty names rather than one per candidate: a full
 * REAP_SCAN_LIMIT sweep of 300 costs ten of these, against the 300 it would
 * cost to ask about each voucher on its own. Scoped to the tenant's own
 * subcollection, so this is an equality filter on a single field and needs
 * no composite index.
 */
async function loadUsernameSiblings(
  namesByTenant: Map<string, Set<string>>
): Promise<Map<string, ReapView[]>> {
  const siblings = new Map<string, ReapView[]>();

  for (const [tenantId, names] of namesByTenant) {
    for (const batch of chunk([...names], USERNAME_CHUNK)) {
      const rows = await db()
        .select()
        .from(vouchers)
        .where(and(eq(vouchers.tenantId, tenantId), inArray(vouchers.username, batch)));

      for (const row of rows) {
        const view = reapViewOf(row.id, row);
        const key = `${tenantId}/${view.username}`;
        siblings.set(key, [...(siblings.get(key) ?? []), view]);
      }
    }
  }

  return siblings;
}

/** A voucher's place in the retry list, kept in the path form the list has always used. */
const voucherPath = (tenantId: string, id: string) => `tenants/${tenantId}/vouchers/${id}`;
function parseVoucherPath(path: string): { tenantId: string; id: string } | null {
  const m = /^tenants\/([^/]+)\/vouchers\/([^/]+)$/.exec(path);
  return m ? { tenantId: m[1], id: m[2] } : null;
}

type VoucherRow = typeof vouchers.$inferSelect;

/** Reads the retried vouchers. False when the read failed, so the list carries over untouched. */
async function readRetryRows(retries: ReapRetry[], into: Map<string, VoucherRow>, errors: string[]): Promise<boolean> {
  try {
    const byTenant = new Map<string, string[]>();
    for (const entry of retries) {
      const at = parseVoucherPath(entry.path);
      if (at) byTenant.set(at.tenantId, [...(byTenant.get(at.tenantId) ?? []), at.id]);
    }
    for (const [tenantId, ids] of byTenant) {
      const rows = await db()
        .select()
        .from(vouchers)
        .where(and(eq(vouchers.tenantId, tenantId), inArray(vouchers.id, ids)));
      for (const row of rows) into.set(voucherPath(row.tenantId, row.id), row);
    }
    return true;
  } catch (error) {
    // They carry over untouched, since a path neither failed nor settled
    // this run keeps its place in the list.
    errors.push(`reap retry read failed: ${String(error)}`);
    return false;
  }
}

async function runVoucherReap(): Promise<Omit<CronResult, "job" | "ms">> {
  const errors: string[] = [];
  const now = new Date();
  const cutoff = new Date(now.getTime() - REAP_AFTER_MS);

  const [stateRow] = await db().select().from(cronState).where(eq(cronState.id, REAP_CURSOR));
  const stateData = (stateRow?.data ?? {}) as Record<string, unknown>;
  const after = stateRow?.expiresAt ?? new Date(0);
  const previousRetries = reapRetriesOf(stateData.retry);

  const tally = { scanned: 0, deleted: 0, keptInUse: 0, keptInGrace: 0, retried: 0 };
  const summaryOf = (retryPending: number, gaveUp: number) => ({
    ...tally,
    retryPending,
    gaveUp,
  });

  // Earlier failures first: they have waited longest, and they are the ones
  // the cursor has already gone past and will never bring back by itself.
  // See `ReapRetry` in lib/voucher-reap.ts.
  const retryRows = new Map<string, VoucherRow>();
  const retryReadOk =
    previousRetries.length === 0 || (await readRetryRows(previousRetries, retryRows, errors));

  let slice: VoucherRow[] = [];
  if (after < cutoff) {
    try {
      slice = await db()
        .select()
        .from(vouchers)
        .where(and(eq(vouchers.status, "expired"), gt(vouchers.expiresAt, after), lte(vouchers.expiresAt, cutoff)))
        .orderBy(asc(vouchers.expiresAt), byteOrder(vouchers.id))
        .limit(REAP_SCAN_LIMIT);
    } catch (error) {
      errors.push(`reap query failed: ${String(error)}`);
    }
  }

  // A retried voucher that no longer exists has nothing left to delete for.
  const settled: string[] = [];
  const failed: string[] = [];
  const candidates: Array<{ row: VoucherRow; path: string; fromSlice: boolean }> = [];
  const seen = new Set<string>();
  if (retryReadOk) {
    for (const entry of previousRetries) {
      const row = retryRows.get(entry.path);
      if (!row) {
        settled.push(entry.path);
        continue;
      }
      seen.add(entry.path);
      candidates.push({ row, path: entry.path, fromSlice: false });
    }
  }
  for (const row of slice) {
    const path = voucherPath(row.tenantId, row.id);
    if (seen.has(path)) continue;
    candidates.push({ row, path, fromSlice: true });
  }

  // Which names this batch is about, gathered before anything is deleted so
  // the ownership question costs a handful of queries instead of one per
  // candidate. Rows that can never be reaped are left out of the lookup but
  // still walked below, because the cursor has to move past them.
  const namesByTenant = new Map<string, Set<string>>();
  for (const { row } of candidates) {
    if (!row.locationId || !row.username) continue;
    const names = namesByTenant.get(row.tenantId) ?? new Set<string>();
    names.add(row.username);
    namesByTenant.set(row.tenantId, names);
  }

  let siblings: Map<string, ReapView[]>;
  try {
    siblings = await loadUsernameSiblings(namesByTenant);
  } catch (error) {
    // Without this the job cannot tell a free name from one a live plan is
    // using, and guessing is what this fix exists to stop. Nothing is
    // deleted, and neither the cursor nor the retry list moves, so the next
    // run tries the same work again.
    return {
      ok: false,
      summary: summaryOf(previousRetries.length, 0),
      errors: [...errors, `reap sibling lookup failed: ${String(error)}`],
    };
  }

  let highWater = after;

  for (const { row: voucher, path, fromSlice } of candidates) {
    if (tally.deleted >= REAP_LIMIT) break;

    const expiresAt = voucher.expiresAt;

    // The cursor advances past every slice row this loop finishes with,
    // including the ones it skips or fails on - otherwise a voucher that can
    // never be reaped (no location, no router) would pin the mark and stall
    // the job behind it forever. A failure goes on the retry list instead
    // of being lost, which is what it used to be.
    if (fromSlice) tally.scanned++;
    else tally.retried++;

    const tenantId = voucher.tenantId;

    try {
      if (!voucher.locationId) {
        settled.push(path);
        continue;
      }

      // The one question this job gets wrong if it asks it of a single
      // row: a revive leaves this voucher expired while a newer one on
      // the same credential is the live plan. See lib/voucher-reap.ts. Asked
      // again of a retry too, since a customer may have come back since.
      const view = reapViewOf(voucher.id, voucher);
      const verdict = reapVerdict(
        view,
        siblings.get(`${tenantId}/${view.username}`) ?? [view],
        cutoff
      );

      if (!verdict.reap) {
        if (verdict.reason === "name-in-use") tally.keptInUse++;
        if (verdict.reason === "name-in-grace") tally.keptInGrace++;
        settled.push(path);
        continue;
      }

      const resolved = await getRouterForLocation(tenantId, voucher.locationId);
      if (!resolved) {
        settled.push(path);
        continue;
      }

      const result = await deleteHotspotUser(resolved.config, voucher.username);

      // "not found" is success in the only sense that matters: the user is
      // not on the router, which is the state this job is trying to reach.
      // Stamping it keeps the reconciliation view from reporting it as
      // unexplained drift, which it would otherwise do forever.
      const gone =
        result.success || /not found/i.test(result.error ?? "");

      if (!gone) {
        errors.push(`voucher ${voucher.id}: ${result.error ?? "unknown error"}`);
        failed.push(path);
        continue;
      }

      await db()
        .update(vouchers)
        .set({ routerUserReapedAt: new Date(), routerUserRemovedBy: "reaper" })
        .where(and(eq(vouchers.tenantId, tenantId), eq(vouchers.id, voucher.id)));
      settled.push(path);
      tally.deleted++;
    } catch (error) {
      errors.push(`voucher ${voucher.id}: ${String(error)}`);
      failed.push(path);
    } finally {
      if (fromSlice && expiresAt && expiresAt > highWater) highWater = expiresAt;
    }
  }

  const { retries, givenUp } = nextReapRetries(previousRetries, failed, settled, now);
  for (const entry of givenUp) {
    errors.push(
      `voucher ${entry.path}: gave up after ${entry.attempts} failed attempts since ${entry.firstFailedAt.toISOString()}`
    );
  }

  const retriesKey = (list: ReapRetry[]) =>
    list.map((entry) => `${entry.path}:${entry.attempts}`).join("|");
  const retriesChanged = retriesKey(retries) !== retriesKey(previousRetries);

  if (highWater > after || retriesChanged) {
    try {
      const values = {
        expiresAt: highWater > after ? highWater : (stateRow?.expiresAt ?? null),
        data: {
          ...stateData,
          retry: retries.map((entry) => ({
            path: entry.path,
            attempts: entry.attempts,
            firstFailedAt: entry.firstFailedAt,
          })),
        },
        updatedAt: new Date(),
      };
      await db()
        .insert(cronState)
        .values({ id: REAP_CURSOR, ...values })
        .onConflictDoUpdate({ target: cronState.id, set: values });
    } catch (error) {
      errors.push(`reap state write failed: ${String(error)}`);
    }
  }

  return {
    ok: errors.length === 0,
    summary: summaryOf(retries.length, givenUp.length),
    errors,
  };
}

export async function runCronJob(job: CronJobName): Promise<CronResult> {
  const started = Date.now();
  const result =
    job === "router-health"
      ? await runRouterHealth()
      : job === "voucher-expiry"
        ? await runVoucherExpiry()
        : job === "payment-reconcile"
          ? await runPaymentReconcile()
          : job === "sales-digest"
            ? await runSalesDigest()
            : job === "plan-fee-due"
              ? await runPlanFeeDue()
              : job === "webhook-deliver"
                ? await runWebhookDeliver()
                : await runVoucherReap();

  return { job, ...result, ms: Date.now() - started };
}
