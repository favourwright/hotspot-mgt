/**
 * `pendingPurchases/{reference}`: what a buyer agreed to pay for, written by
 * /api/purchase/initiate before the charge exists at Knomad Pay.
 *
 * Fulfilment reads the tenant, plan, location, buyer, intent, device and
 * amount from here, never from the request or the charge's metadata. The
 * metadata is still attached to the charge, because the webhook and the
 * reconcile cron use it to find the sale at all, but it decides nothing.
 *
 * Server-side only by rule: a client able to write here could agree to any
 * price it liked.
 */

import type { FeeBearer } from "@/lib/processing-fees";
import { randomBytes } from "crypto";
import { eq, gte } from "drizzle-orm";
import { db } from "@/lib/db";
import { pendingPurchases } from "@/lib/db-schema";
import { newPurchaseReference, type CommissionBasis } from "@/lib/charge-authority";
import type { PurchaseIntent } from "@/lib/voucher-renewal";
import type { OverflowDecision } from "@/lib/customer-seats";

/**
 * How long the checkout is considered current. For display and logging
 * only: a charge that lands later with the right amount is still honoured,
 * because by then the money has moved.
 */
const CHECKOUT_WINDOW_MS = 30 * 60 * 1000;

/** Kept for reconciliation, then removed by the reconcile cron's purge. */
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export interface PendingPurchase {
  reference: string;
  tenantId: string;
  userId: string;
  userEmail: string;
  planId: string;
  locationId: string;
  intent: PurchaseIntent;
  deviceMac: string | null;
  deviceIp: string | null;
  /** What the customer is charged: price plus any passed-through fee. */
  amountKobo: number;
  /** The two parts of it, so the split can be checked against what was sent. */
  priceKobo: number;
  feeKobo: number;
  platformShareKobo: number | null;
  /**
   * The commission rate the split was worked out at, and why. Fulfilment
   * checks the split against these, not the tenant's rate when the payment
   * lands (`agreedCommission`, lib/charge-authority.ts). Null on records
   * written before they were stored.
   */
  platformFeePercent: number | null;
  commissionBasis: CommissionBasis | null;
  /**
   * Overflow billing's decision for this buyer (lib/customer-seats.ts), in
   * shadow mode: recorded, never charged. Null when overflow billing is off,
   * the plan has no customer limit, or the record predates it.
   */
  overflowDecision: OverflowDecision | null;
  currency: "NGN";
  /** The tenant's payee at Knomad Pay the sale was split to; null with no split. */
  payeeReference: string | null;
  bearer: FeeBearer;
  /**
   * The payment fee the tenant was charged in the split, fixed at checkout
   * (`tenantPaymentFee`): 0 when they do not bear it. Null on records from before it was
   * (2026-12-06), split by the old rule (`saleShares`).
   */
  tenantFeeKobo: number | null;
  /** Which hook call allowed this checkout, for tracing; null if none ran. */
  hookDecision: { hookId: string; requestId: string; outcome: string } | null;
  /**
   * Set when starting the charge got no clear answer from Knomad Pay, and
   * cleared once a later tap resumes it with a checkout. Only such a record
   * can be resumed (lib/checkout-resume.ts). Null otherwise.
   */
  startUnclearAt: Date | null;
  createdAt: Date;
  expiresAt: Date;
}

export function mintPurchaseReference(now = Date.now()): string {
  return newPurchaseReference(now, randomBytes(8).toString("hex"));
}

export async function createPendingPurchase(
  record: Omit<PendingPurchase, "createdAt" | "expiresAt" | "startUnclearAt">
): Promise<void> {
  const now = Date.now();
  // create(), not set(): a reference is minted once, and a collision would
  // mean two checkouts sharing one record.
  // A plain insert: a second record under the same reference fails on the
  // primary key, as create() did.
  await db()
    .insert(pendingPurchases)
    .values({
      ...record,
      createdAt: new Date(now),
      expiresAt: new Date(now + CHECKOUT_WINDOW_MS),
      deleteAt: new Date(now + RETENTION_MS),
    });
}

/**
 * The charge for this record could not be started and the answer was unclear,
 * so the buyer's next tap may resume it (lib/checkout-resume.ts). Only these
 * two fields ever change on a record: what was agreed never does.
 */
export async function markStartUnclear(reference: string, code: string): Promise<void> {
  await updatePending(reference, { startUnclearAt: new Date(), startUnclearCode: code });
}

/** A resumed start that got its checkout: no longer resumable. */
export async function clearStartUnclear(reference: string): Promise<void> {
  await updatePending(reference, { startUnclearAt: null, startUnclearCode: null });
}

/** Firestore's update() threw on a missing record; so does this. */
async function updatePending(
  reference: string,
  values: { startUnclearAt: Date | null; startUnclearCode: string | null }
): Promise<void> {
  const updated = await db()
    .update(pendingPurchases)
    .set(values)
    .where(eq(pendingPurchases.reference, reference))
    .returning({ reference: pendingPurchases.reference });
  if (updated.length === 0) throw new Error(`pending purchase ${reference} not found`);
}

/** The pending purchases started since `sinceMs`, for reconciliation. */
export async function listRecentPendingPurchases(sinceMs: number): Promise<PendingPurchase[]> {
  const rows = await db()
    .select()
    .from(pendingPurchases)
    .where(gte(pendingPurchases.createdAt, new Date(sinceMs)));
  return rows.map(fromStored);
}

export async function getPendingPurchase(
  reference: string
): Promise<PendingPurchase | null> {
  // Only references this app minted can have a record; anything else would
  // not be a valid document id anyway.
  if (!/^hs_\d+_[0-9a-f]{16}$/.test(reference)) return null;

  const [row] = await db().select().from(pendingPurchases).where(eq(pendingPurchases.reference, reference));
  return row ? fromStored(row) : null;
}

function fromStored(row: typeof pendingPurchases.$inferSelect): PendingPurchase {
  const d = row as unknown as Record<string, unknown>;
  return {
    ...(d as unknown as PendingPurchase),
    // Absent on records from before they were stored: null, never undefined,
    // so "not recorded" reads the same however the record was loaded.
    platformFeePercent: typeof d.platformFeePercent === "number" ? d.platformFeePercent : null,
    tenantFeeKobo: typeof d.tenantFeeKobo === "number" ? d.tenantFeeKobo : null,
    commissionBasis: d.commissionBasis === "plan" || d.commissionBasis === "overflow" ? d.commissionBasis : null,
    overflowDecision:
      d.overflowDecision && typeof d.overflowDecision === "object" ? (d.overflowDecision as OverflowDecision) : null,
    startUnclearAt: d.startUnclearAt ? toDate(d.startUnclearAt) : null,
    createdAt: toDate(d.createdAt),
    expiresAt: toDate(d.expiresAt),
  };
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (value && typeof (value as { toDate?: unknown }).toDate === "function") {
    return (value as { toDate(): Date }).toDate();
  }
  return new Date(0);
}
