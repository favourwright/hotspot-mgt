/**
 * The plans the Transactions plan filter offers: every plan with a sale,
 * deleted ones included, most sales first (`searchSoldPlans`). `q`
 * searches names, `location` follows the page's location filter, and
 * `id` names the one plan a `?plan=` link arrived with.
 */

import { NextRequest, NextResponse } from "next/server";
import { verifyTenantAccessBySlug, handleAuthError, TENANT_SLUG_HEADER } from "@/lib/auth-helpers";
import { searchSoldPlans } from "@/lib/transactions";

export async function GET(request: NextRequest) {
  try {
    const { tenantId } = await verifyTenantAccessBySlug(
      request.headers.get("authorization"),
      request.headers.get(TENANT_SLUG_HEADER)
    );
    const url = request.nextUrl.searchParams;
    const plans = await searchSoldPlans(tenantId, {
      term: url.get("q")?.slice(0, 100) || null,
      locationId: url.get("location")?.slice(0, 100) || null,
      id: url.get("id")?.slice(0, 100) || null,
    });
    return NextResponse.json({ success: true, data: plans });
  } catch (error) {
    console.error("GET transaction plans error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
