import { NextResponse } from "next/server";

import { readTenantRow } from "@/lib/tenant-row";
import { getSessionUser } from "@/lib/session";
import type { AccountSummary } from "@/lib/account-client";

export const dynamic = "force-dynamic";

/**
 * Who the signed-in account is, for the browser's own use: the one place
 * client code learns it, on every page load (providers/auth-provider.tsx).
 *
 * The tenant is four fields, not the row: bank details and payment codes
 * have no business in a browser. A redirect hint or a nav label is all this
 * decides; every page and API route still authorizes on the server.
 *
 * Signed out is an answer (`data: null`), not an error. A database that
 * cannot be reached is a 500, so the browser never reads an outage as a
 * sign-out.
 */
export async function GET() {
  try {
    const user = await getSessionUser();
    if (!user) return NextResponse.json({ success: true, data: null });

    let tenant: AccountSummary["tenant"] = null;
    if (user.tenantId) {
      const data = await readTenantRow(user.tenantId);
      if (data) {
        tenant = {
          id: data.id,
          slug: data.slug,
          businessName: data.businessName,
          monthlyFee: typeof data.monthlyFee === "number" ? data.monthlyFee : null,
        };
      }
    }

    const summary: AccountSummary = {
      user: { uid: user.uid, email: user.email, emailVerified: user.emailVerified },
      role: user.role,
      tenantId: user.tenantId,
      tenant,
    };
    return NextResponse.json({ success: true, data: summary });
  } catch (error) {
    console.error("[auth/me]", error);
    return NextResponse.json({ success: false, error: "Could not check your session" }, { status: 500 });
  }
}
