/**
 * Batches for the codes list's batch filter on the Generate codes page:
 * the newest, or a search by plan or location name (`q`), within the
 * page's location filter (`location`). Light rows, no codes; picking one
 * loads its codes through GET /api/admin/voucher-batches/{id}.
 *
 * A static segment, so Next routes it here before the `[id]` beside it.
 */

import { NextRequest, NextResponse } from "next/server";

import { verifyOwnerWithTenant } from "@/lib/auth-helpers";
import { searchBatchOptions } from "@/lib/voucher-generation";
import { generationErrorResponse } from "@/lib/voucher-generation-http";

export async function GET(request: NextRequest) {
  try {
    const { tenantId } = await verifyOwnerWithTenant(request.headers.get("authorization"));
    const params = request.nextUrl.searchParams;
    return NextResponse.json({
      success: true,
      data: await searchBatchOptions(tenantId, {
        term: params.get("q")?.slice(0, 100) || null,
        // A location id; the tenant scoping keeps another tenant's id empty.
        locationId: params.get("location")?.slice(0, 100) || null,
      }),
    });
  } catch (error) {
    return generationErrorResponse(error);
  }
}
