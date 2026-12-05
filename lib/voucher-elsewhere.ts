/**
 * Which of a tenant's locations a voucher belongs to, when it is not the one
 * the customer is trying it on.
 *
 * A voucher logs in only on its own location's router. Typed on another of
 * the same tenant's routers it fails as "invalid username or password",
 * which sends the customer to re-type a code that is perfectly right. The
 * portal asks this after that failure, and says where the code works.
 *
 * Both the username and the password must match, so it reveals nothing
 * about codes the asker does not already hold: generated usernames can be
 * built from a customer's email handle (lib/voucher-credentials.ts).
 * Covers sold vouchers and unused generated (printed) codes, whose
 * passwords live in their batch.
 */

import { and, eq, inArray } from "drizzle-orm";
import { timingSafeEqual } from "crypto";

import { db } from "@/lib/db";
import { generatedCodes, locations, voucherBatches, vouchers } from "@/lib/db-schema";

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * The name of the location this voucher belongs to, or null when it is
 * this location's, unknown, or the password does not match.
 */
export async function voucherLocationElsewhere(args: {
  tenantId: string;
  /** The location the customer is on, from the router's redirect. */
  currentLocationId: string;
  username: string;
  password: string;
}): Promise<string | null> {
  const { tenantId, currentLocationId, username, password } = args;

  const [sold, printed] = await Promise.all([
    db()
      .select({ locationId: vouchers.locationId, password: vouchers.password })
      .from(vouchers)
      .where(and(eq(vouchers.tenantId, tenantId), eq(vouchers.username, username), eq(vouchers.status, "active"))),
    db()
      .select({ batchId: generatedCodes.batchId })
      .from(generatedCodes)
      .where(and(eq(generatedCodes.tenantId, tenantId), eq(generatedCodes.username, username))),
  ]);

  let locationId = sold.find((v) => same(v.password, password))?.locationId ?? null;

  if (!locationId && printed.length > 0) {
    const batches = await db()
      .select({ locationId: voucherBatches.locationId, codes: voucherBatches.codes })
      .from(voucherBatches)
      .where(and(eq(voucherBatches.tenantId, tenantId), inArray(voucherBatches.id, printed.map((p) => p.batchId))));
    for (const batch of batches) {
      const codes = (batch.codes ?? []) as Array<{ username?: unknown; password?: unknown }>;
      if (codes.some((c) => c.username === username && typeof c.password === "string" && same(c.password, password))) {
        locationId = batch.locationId;
        break;
      }
    }
  }

  if (!locationId || locationId === currentLocationId) return null;

  // The current name, not the one stamped on the voucher when it was sold.
  const [location] = await db()
    .select({ name: locations.name })
    .from(locations)
    .where(and(eq(locations.tenantId, tenantId), eq(locations.id, locationId)));
  return location?.name ?? null;
}
