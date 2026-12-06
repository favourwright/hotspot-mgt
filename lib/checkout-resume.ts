/**
 * Whether a buyer's tap on Pay may resume the checkout whose start got no
 * answer, instead of minting a new reference.
 *
 * Knomad Pay's rule for an unclear answer (OUTCOME_UNKNOWN, a timeout) is to
 * send the same request again, never a new reference: the gateway resumes the
 * charge it began. `startKnomadPayCharge` already does that within one tap. On
 * 2026-11-27 the outage outlasted the tap, the buyer tapped seven times, and
 * each tap left a new reference and a new orphaned record. Carrying the
 * reference from one tap to the next keeps it to one.
 *
 * Only when nothing the money depends on has changed. The record is what
 * fulfilment honours, and it is never rewritten, so a resumed checkout must
 * be exactly the one it describes: the same buyer, sale, amount, split and
 * rate. Anything different is a new checkout under a new reference, which is
 * always safe. Kept free of Firestore so `npm run test:purchase-initiate`
 * can pin it.
 */
import type { PendingPurchase } from "@/lib/pending-purchases";

/** How long after the first try a checkout may be resumed. The record's own window is 30 minutes. */
export const RESUME_WINDOW_MS = 15 * 60_000;

/** What a fresh checkout would record, compared field by field with the stored one. */
export type CheckoutFacts = Pick<
  PendingPurchase,
  | "tenantId"
  | "userId"
  | "userEmail"
  | "planId"
  | "locationId"
  | "intent"
  | "deviceMac"
  | "deviceIp"
  | "amountKobo"
  | "priceKobo"
  | "feeKobo"
  | "platformShareKobo"
  | "platformFeePercent"
  | "commissionBasis"
  | "overflowDecision"
  | "currency"
  | "payeeReference"
  | "bearer"
  | "tenantFeeKobo"
>;

const COMPARED: (keyof CheckoutFacts)[] = [
  "tenantId",
  "userId",
  "userEmail",
  "planId",
  "locationId",
  "intent",
  "deviceMac",
  "deviceIp",
  "amountKobo",
  "priceKobo",
  "feeKobo",
  "platformShareKobo",
  "platformFeePercent",
  "commissionBasis",
  "overflowDecision",
  "currency",
  "payeeReference",
  "bearer",
  "tenantFeeKobo",
];

/** Undefined and null are the same "not recorded", and objects compare by value. */
function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Null when the stored checkout may be resumed, otherwise why not (for the
 * log; the buyer just gets a new checkout).
 */
export function resumeRefusal(
  stored: (CheckoutFacts & { createdAt: Date; startUnclearAt: Date | null }) | null,
  fresh: CheckoutFacts,
  now: Date
): string | null {
  if (!stored) return "no such checkout";
  // Only a start that got no answer. One that got a checkout may have been
  // paid; one that was refused is refused.
  if (!stored.startUnclearAt) return "its start did not fail unclearly";
  if (now.getTime() - stored.createdAt.getTime() > RESUME_WINDOW_MS) return "too old";
  for (const field of COMPARED) {
    if (!same(stored[field], fresh[field])) return `${field} changed`;
  }
  return null;
}
