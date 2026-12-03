/**
 * Reading and resolving `paymentReviews`: charges that cleared and that
 * fulfilment could not honour automatically.
 *
 * Every review ends one of two ways, and both are a person's decision:
 *
 *  - **fulfilled**: the superadmin overrules the check that stopped it (a
 *    plan switched off mid-checkout, an amount that does not match) and the
 *    ordinary fulfilment runs with that check waived;
 *  - **refunded**: the money goes back by hand, on Monnify's dashboard, and
 *    the reference is added to `reconcileSkips` so nothing ever tries to
 *    fulfil it again.
 *
 * Refunding itself is not done from here yet: it is irreversible, and live
 * refunds through Knomad Pay wait on Monnify's activation. This page records
 * that it happened.
 */

import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { billingCharges, paymentReviews, reconcileSkips, tenants } from "@/lib/db-schema";
import { byteOrder } from "@/lib/db-rows";
import { verifyKnomadPayCharge } from "@/lib/knomad-pay";
import { fulfilVoucherPurchase } from "@/lib/voucher-fulfilment";
import {
  UNFULFILLABLE_REVIEW_KINDS,
  type PaymentReviewKind,
  type PaymentReviewPurpose,
  type PaymentReviewView,
} from "@/lib/payment-review-kinds";

/** Newest first. Bounded: reviews should be rare, and a hundred is a backlog. */
const LIST_LIMIT = 100;

export async function listPaymentReviews(): Promise<PaymentReviewView[]> {
  const rows = await db()
    .select()
    .from(paymentReviews)
    .orderBy(desc(paymentReviews.createdAt), desc(byteOrder(paymentReviews.reference)))
    .limit(LIST_LIMIT);

  // One read for every business named, rather than one per row.
  const tenantIds = [...new Set(rows.map((d) => d.tenantId).filter((id) => id.length > 0))];
  const names = new Map<string, string>();
  if (tenantIds.length > 0) {
    const found = await db()
      .select({ id: tenants.id, businessName: tenants.businessName })
      .from(tenants)
      .where(inArray(tenants.id, tenantIds));
    for (const t of found) names.set(t.id, t.businessName);
  }

  return rows.map((d) => {
    return {
      reference: d.reference,
      purpose: d.purpose === "billing" ? "billing" : "voucher",
      tenantId: d.tenantId ?? "",
      businessName: names.get(d.tenantId) ?? null,
      kind: d.kind as PaymentReviewKind,
      detail: d.detail ?? "",
      amountKobo: d.amountKobo,
      currency: d.currency ?? "NGN",
      chargedEmail: d.chargedEmail ?? "",
      buyerUid: d.buyerUid ?? null,
      planId: d.planId ?? null,
      locationId: d.locationId ?? null,
      createdAt: iso(d.createdAt),
      resolvedAt: iso(d.resolvedAt),
      resolution: (d.resolution ?? null) as PaymentReviewView["resolution"],
      resolutionNote: d.resolutionNote ?? null,
      resolvedBy: d.resolvedBy ?? null,
      voucherId: d.voucherId ?? null,
    };
  });
}

export class ReviewError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

/**
 * Honours a reviewed charge: runs fulfilment with the overrulable checks
 * waived. Idempotent, like fulfilment itself, so a double click issues one
 * voucher.
 */
export async function fulfilReviewedPayment(args: {
  reference: string;
  note: string | null;
  resolvedBy: string;
}): Promise<{ voucherId: string | undefined; pending: boolean }> {
  const review = await openReview(args.reference);

  if (review.purpose === "billing" || UNFULFILLABLE_REVIEW_KINDS.includes(review.kind)) {
    throw new ReviewError(
      review.purpose === "billing"
        ? "A billing payment under review can only be refunded."
        : "Nothing left to issue a voucher against. Refund it instead.",
      400
    );
  }

  // Reviews recorded before they carried the sale fall back to the charge's
  // own metadata, which is what the webhook would have used.
  let { buyerUid, buyerEmail, planId, locationId } = review;
  let deviceMac = review.deviceMac;
  if (!buyerUid || !planId || !locationId) {
    const charge = await verifyKnomadPayCharge(args.reference);
    const meta = (charge.data?.metadata ?? {}) as Record<string, unknown>;
    buyerUid ??= typeof meta.userId === "string" ? meta.userId : null;
    planId ??= typeof meta.planId === "string" ? meta.planId : null;
    locationId ??= typeof meta.locationId === "string" ? meta.locationId : null;
    deviceMac ??= typeof meta.deviceMac === "string" ? meta.deviceMac : null;
    buyerEmail ??= review.chargedEmail;
  }
  if (!buyerUid || !planId || !locationId) {
    throw new ReviewError(
      "This charge does not say who bought it or what for. Refund it, or fulfil it by hand.",
      400
    );
  }

  const result = await fulfilVoucherPurchase(
    {
      reference: args.reference,
      tenantId: review.tenantId,
      planId,
      locationId,
      deviceMac,
      // No device to log in: the buyer left the portal long ago.
      deviceIp: null,
      buyer: { uid: buyerUid, email: buyerEmail ?? review.chargedEmail },
    },
    { overrideReview: true }
  );

  if (!result.ok) throw new ReviewError(result.error, result.status);
  if (result.outcome === "in_progress") {
    throw new ReviewError(
      "This charge is being fulfilled right now. Refresh in a minute.",
      409
    );
  }

  await db()
    .update(paymentReviews)
    .set({
      resolvedAt: new Date(),
      resolution: "fulfilled",
      resolutionNote: args.note,
      resolvedBy: args.resolvedBy,
      voucherId: result.voucherId ?? null,
    })
    .where(eq(paymentReviews.reference, args.reference));

  return { voucherId: result.voucherId, pending: result.outcome === "pending" };
}

/**
 * Records that a reviewed charge was refunded, and makes sure
 * the reconcile cron never fulfils it. Both writes in one transaction: a
 * review marked refunded with no skip would be a voucher waiting to happen.
 */
export async function markReviewRefunded(args: {
  reference: string;
  note: string | null;
  resolvedBy: string;
}): Promise<void> {
  await db().transaction(async (tx) => {
    const [review] = await tx
      .select({ purpose: paymentReviews.purpose, resolvedAt: paymentReviews.resolvedAt })
      .from(paymentReviews)
      .where(eq(paymentReviews.reference, args.reference))
      .for("update");
    if (!review) throw new ReviewError("Review not found", 404);
    if (review.resolvedAt) {
      throw new ReviewError("Already resolved", 409);
    }
    if (review.purpose === "billing") {
      // Takes it out of billing's reconcile for good, as the skip below does for a sale.
      await tx
        .update(billingCharges)
        .set({ status: "refunded" })
        .where(eq(billingCharges.reference, args.reference));
    }
    await tx
      .update(paymentReviews)
      .set({
        resolvedAt: new Date(),
        resolution: "refunded",
        resolutionNote: args.note,
        resolvedBy: args.resolvedBy,
      })
      .where(and(eq(paymentReviews.reference, args.reference), isNull(paymentReviews.resolvedAt)));
    const skip = {
      reason: "refunded from payment review",
      note: args.note,
      createdBy: args.resolvedBy,
      createdAt: new Date(),
    };
    // Replaces an earlier skip for the reference, as set() did.
    await tx
      .insert(reconcileSkips)
      .values({ reference: args.reference, ...skip })
      .onConflictDoUpdate({ target: reconcileSkips.reference, set: skip });
  });
}

async function openReview(reference: string) {
  const [d] = await db().select().from(paymentReviews).where(eq(paymentReviews.reference, reference));
  if (!d) throw new ReviewError("Review not found", 404);
  if (d.resolvedAt) throw new ReviewError("Already resolved", 409);
  return {
    purpose: (d.purpose === "billing" ? "billing" : "voucher") as PaymentReviewPurpose,
    kind: d.kind as PaymentReviewKind,
    tenantId: d.tenantId as string,
    chargedEmail: (d.chargedEmail as string) ?? "",
    buyerUid: (d.buyerUid as string | undefined) ?? null,
    buyerEmail: (d.buyerEmail as string | undefined) ?? null,
    planId: (d.planId as string | undefined) ?? null,
    locationId: (d.locationId as string | undefined) ?? null,
    deviceMac: (d.deviceMac as string | undefined) ?? null,
  };
}

function iso(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof (value as { toDate?: unknown }).toDate === "function") {
    return (value as { toDate(): Date }).toDate().toISOString();
  }
  return null;
}
