import Link from "next/link";
import { Ban, TriangleAlert } from "lucide-react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { tenantHref } from "@/lib/tenant-url";
import { formatDay } from "@/lib/utils";
import { CUSTOMER_OVERFLOW, PLAN_LIMIT_CATALOG, needsAttention } from "@/lib/plan-limit-catalog";
import type { PlanUsageLine } from "@/lib/plan-usage";
import { generatedCodesNote, type GenerationOption } from "@/lib/overflow";

/**
 * Says, on every admin page, that the tenant is near or at its customer
 * limit, for as long as that is true.
 *
 * A standing condition, which is what the notice region is for: at the limit
 * the tenant is losing customers it never sees, and the owner who most needs
 * to know is the one who never opens Settings. The emails go once per
 * crossing; this stays up. Shown only from 80%, so it is not a permanent
 * fixture, and it links to the usage panel rather than repeating it.
 *
 * Only the customer limit gets one. Running out of routers or codes is met
 * at the moment of trying to add one, by the refusal itself.
 */
export function CustomerLimitBanner({
  line,
  planName,
  tenantSlug,
  generation = null,
}: {
  line: PlanUsageLine | null;
  planName: string;
  tenantSlug: string;
  /**
   * At the limit: what the tenant can do with generated codes, which never
   * count against it (lib/generation-option.ts). Null otherwise.
   */
  generation?: GenerationOption | null;
}) {
  const generationNote = generation ? generatedCodesNote(generation) : null;
  const generationHref = tenantHref(tenantSlug, generation === "addon" ? "/admin/addons" : "/admin/generate");
  if (!line || line.allowed === null || !needsAttention(line.state)) return null;

  const usageHref = `${tenantHref(tenantSlug, "/admin/settings")}#usage`;
  const noun = PLAN_LIMIT_CATALOG.maxCustomers.nouns.many;
  const plan = planName ? ` on the ${planName} plan` : "";
  const frees = line.nextSeatFreesAt
    ? ` The next seat frees on ${formatDay(line.nextSeatFreesAt)}.`
    : "";

  // Selling beyond the limit: nobody is turned away, so the notice says what
  // happens instead, and only once they are at it (lib/plan-limit-catalog.ts).
  if (line.overflow) {
    if (line.state !== "at" && line.state !== "over") return null;
    return (
      <Alert>
        <TriangleAlert className="h-4 w-4" />
        <AlertDescription>
          You are at your limit of {line.allowed} {noun}
          {plan}. {CUSTOMER_OVERFLOW.atLimit(line.overflow.feePercent, line.overflow.charging)}{" "}
          <Link href={usageHref} className="underline">
            Upgrade or view usage
          </Link>
        </AlertDescription>
      </Alert>
    );
  }

  if (line.state === "approaching") {
    const left = line.allowed - line.used;
    return (
      <Alert>
        <TriangleAlert className="h-4 w-4" />
        <AlertDescription>
          You have {line.used} of {line.allowed} {noun}{plan}. After {left} more new{" "}
          {left === 1 ? "customer" : "customers"}, new ones will be turned away before they can
          pay.{" "}
          <Link href={usageHref} className="underline">
            View usage
          </Link>
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <Alert variant="destructive">
      <Ban className="h-4 w-4" />
      <AlertDescription>
        {line.state === "over"
          ? `You are over your limit of ${line.allowed} ${noun}${plan}.`
          : `You are at your limit of ${line.allowed} ${noun}${plan}.`}{" "}
        New customers are being turned away. Returning customers can still buy.{frees}{" "}
        {generationNote ? (
          <>
            {generationNote}{" "}
            <Link href={generationHref} className="underline">
              {generation === "addon" ? "See addons" : generation === "buy_credits" ? "Buy credits" : "Generate codes"}
            </Link>
            {" or "}
          </>
        ) : null}
        <Link href={usageHref} className="underline">
          {generationNote ? "upgrade" : "Upgrade or view usage"}
        </Link>
      </AlertDescription>
    </Alert>
  );
}
