/**
 * What a tenant at a hard customer limit can do with generated codes, which
 * never count against that limit (docs/voucher-generation.md). Feeds the one
 * sentence the limit emails and the admin banner say about it
 * (`generatedCodesNote`, lib/overflow.ts). Its own file because it reads
 * voucher generation, which the billing modules must not import.
 */

import { getEntitlementState } from "@/lib/entitlements";
import { getGenerationQuota } from "@/lib/voucher-generation";
import { VOUCHER_GENERATION_ADDON } from "@/lib/addon-catalog";
import type { GenerationOption } from "@/lib/overflow";

/**
 * What a full tenant can do with generated codes, for the sentence that
 * points them at it (`generatedCodesNote`). Asked only when a tenant is at
 * its limit, so the reads are rare. A failure answers "addon", which is true
 * of everyone: generation exists.
 */
export async function getGenerationOption(tenantId: string): Promise<GenerationOption> {
  try {
    const entitlement = await getEntitlementState(tenantId, VOUCHER_GENERATION_ADDON);
    if (!entitlement.entitled) return "addon";
    const quota = await getGenerationQuota(tenantId);
    return quota.available === null || quota.available > 0 ? "generate" : "buy_credits";
  } catch (error) {
    console.error(`[overflow] generation option for ${tenantId} not resolved:`, error);
    return "addon";
  }
}
