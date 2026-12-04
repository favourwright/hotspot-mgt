import { cache } from "react";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { platformConfig } from "@/lib/db-schema";
import { parseRow } from "@/lib/db-rows";
import { PlatformConfig, PlatformConfigSchema } from "@/types/schemas";
import { createDocCache } from "@/lib/doc-cache";

const PLATFORM_CONFIG_DOC = "config";

/**
 * One document, read on every checkout, every fee estimate, every router or
 * location provision - and written only by the superadmin config page.
 *
 * React's cache() below already collapses the repeats inside a single
 * render; this is what stops the *next* visitor paying for the same read.
 * setPlatformConfig invalidates, so a superadmin saving the page sees their
 * own change immediately rather than in five minutes.
 */
const CONFIG_CACHE_MS = 5 * 60 * 1000;
const CONFIG_CACHE_KEY = "platform-config";
const configCache = createDocCache<PlatformConfig>(CONFIG_CACHE_MS);

/**
 * Default platform config used when the row does not exist yet.
 * Billing plans used to live here too - they're now their own collection
 * (see lib/billing-plans.ts); this doc is just WireGuard server config and
 * the payment fee settings now.
 */
export const DEFAULT_PLATFORM_CONFIG: PlatformConfig = {
  feeBearer: "platform",
  wireguard: {
    serverPublicKey: "",
    serverEndpoint: "",
    tunnelSubnet: "10.10.0.0/16",
  },
  processingFeePassthrough: {
    enabled: false,
    percent: 1.5,
    flatFeeKobo: 10000,
    capKobo: 200000,
    waiveFlatFeeBelowKobo: 250000,
  },
  planFeeGraceDays: 3,
  serverCheckoutRequiredSince: null,
  overflowBilling: "off",
  fairPlanChanges: true,
  voucherGeneration: { maxBatchSize: 200, maxUnusedPerRouter: 5000, creditPriceKobo: 0, minCreditPurchase: 50 },
};

/**
 * Fetch platform config.
 * Falls back to DEFAULT_PLATFORM_CONFIG if the
 * document does not exist yet.
 *
 * Two layers: React cache() deduplicates within one render, configCache
 * reuses the read across requests until a superadmin saves the page.
 */
export const getPlatformConfig = cache(
  async (): Promise<PlatformConfig> => {
    try {
      return await configCache.get(CONFIG_CACHE_KEY, loadPlatformConfig);
    } catch (error) {
      // Falling back to defaults is the right answer for one request and the
      // wrong thing to remember: a transient database error would otherwise
      // pin `feeBearer` to its default for the whole TTL, which moves
      // real money for every sale in that window. The catch therefore sits
      // outside the cache - a rejected load is never stored, so the next
      // reader tries again.
      console.error("Failed to fetch platform config, using defaults:", error);
      return DEFAULT_PLATFORM_CONFIG;
    }
  }
);

async function loadPlatformConfig(): Promise<PlatformConfig> {
  const [row] = await db()
    .select()
    .from(platformConfig)
    .where(eq(platformConfig.id, PLATFORM_CONFIG_DOC));

  if (!row) {
    // No row yet: use the defaults, and store them for next time.
    await setPlatformConfig(DEFAULT_PLATFORM_CONFIG);
    return DEFAULT_PLATFORM_CONFIG;
  }

  return parseRow(PlatformConfigSchema, "platformConfig", row);
}

/**
 * Update platform config.
 * Called by superadmin API routes only.
 */
export async function setPlatformConfig(
  config: Omit<PlatformConfig, "updatedAt">
): Promise<void> {
  // Every column is set: callers pass the whole config, as they did when this
  // was a merge into one document.
  const values = {
    feeBearer: config.feeBearer,
    wireguard: config.wireguard,
    processingFeePassthrough: config.processingFeePassthrough,
    planFeeGraceDays: config.planFeeGraceDays,
    serverCheckoutRequiredSince: config.serverCheckoutRequiredSince,
    overflowBilling: config.overflowBilling,
    fairPlanChanges: config.fairPlanChanges,
    voucherGeneration: config.voucherGeneration,
    updatedAt: new Date(),
  };
  await db()
    .insert(platformConfig)
    .values({ id: PLATFORM_CONFIG_DOC, ...values })
    .onConflictDoUpdate({ target: platformConfig.id, set: values });

  // The next reader must see what was just saved, not the copy from before.
  configCache.invalidate(CONFIG_CACHE_KEY);
}
