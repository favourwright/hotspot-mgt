import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { getTenant } from "@/lib/tenant-context";
import { getTenantLocations } from "@/lib/firestore-helpers";
import { findLocationByKey } from "@/lib/location-key";
import { voucherLocationElsewhere } from "@/lib/voucher-elsewhere";
import { rateLimit } from "@/lib/rate-limit";
import { clientIp } from "@/lib/client-ip";

const BodySchema = z.object({
  tenantSlug: z.string().min(1).max(64),
  /** The location key the router's redirect named. */
  location: z.string().min(1).max(64),
  username: z.string().min(1).max(128),
  password: z.string().min(1).max(128),
});

/**
 * After a failed portal sign-in: is this voucher for another of the
 * tenant's locations? Answers `{ locationName }`, null when not. See
 * lib/voucher-elsewhere.ts.
 *
 * Public, because the asker is on the paywall with no account. Both
 * credentials must match, and it is rate limited per address with room for
 * a whole venue behind one (lib/client-ip.ts).
 */
const LIMIT = { max: 30, windowMs: 60_000 };

export async function POST(request: NextRequest) {
  if (!rateLimit(`portal-voucher-location:${clientIp(request.headers)}`, LIMIT).ok) {
    return NextResponse.json({ success: false, error: "Too many requests" }, { status: 429 });
  }

  const parsed = BodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: "Invalid request" }, { status: 400 });
  }
  const { tenantSlug, location, username, password } = parsed.data;

  try {
    const tenant = await getTenant(tenantSlug);
    if (!tenant) return NextResponse.json({ success: true, data: { locationName: null } });

    const current = findLocationByKey(await getTenantLocations(tenant.id), location);
    // Without knowing where the customer is, "it's for another location"
    // cannot be said.
    if (!current) return NextResponse.json({ success: true, data: { locationName: null } });

    const locationName = await voucherLocationElsewhere({
      tenantId: tenant.id,
      currentLocationId: current.id,
      username: username.trim(),
      password,
    });
    return NextResponse.json({ success: true, data: { locationName } });
  } catch (error) {
    console.error("[portal] voucher-location:", error);
    return NextResponse.json({ success: false, error: "Lookup failed" }, { status: 500 });
  }
}
