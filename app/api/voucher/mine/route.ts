import { NextRequest, NextResponse } from "next/server";

import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { vouchers } from "@/lib/db-schema";
import { byteOrder } from "@/lib/db-rows";
import { verifyAuthenticated, handleAuthError } from "@/lib/auth-helpers";
import { rateLimit } from "@/lib/rate-limit";
import {
  CUSTOMER_VOUCHER_LIMIT,
  CUSTOMER_VOUCHER_PAGE,
  isPlainDocumentId,
  serializeCustomerVoucher,
} from "@/lib/customer-voucher";
import { sellsAtSeveralLocations } from "@/lib/selling-location";

/**
 * The signed-in customer's own vouchers at one tenant, newest first.
 *
 * The filter is the verified uid, never anything in the request, so the only
 * thing a tenant id can change is which of their own vouchers they see.
 */
export async function GET(request: NextRequest) {
  try {
    const user = await verifyAuthenticated(request.headers.get("authorization"));

    const tenantId = request.nextUrl.searchParams.get("tenantId");
    if (!isPlainDocumentId(tenantId)) {
      return NextResponse.json(
        { success: false, error: "tenantId is required" },
        { status: 400 }
      );
    }

    if (!rateLimit(`customer-vouchers:${user.uid}`, CUSTOMER_VOUCHER_LIMIT).ok) {
      return NextResponse.json(
        { success: false, error: "Too many requests" },
        { status: 429 }
      );
    }

    const [rows, showLocation] = await Promise.all([
      db()
        .select()
        .from(vouchers)
        .where(and(eq(vouchers.tenantId, tenantId), eq(vouchers.userId, user.uid)))
        .orderBy(desc(vouchers.createdAt), desc(byteOrder(vouchers.id)))
        .limit(CUSTOMER_VOUCHER_PAGE),
      sellsAtSeveralLocations(tenantId),
    ]);

    return NextResponse.json({
      success: true,
      data: rows.map((row) => serializeCustomerVoucher(row.id, row, showLocation)),
    });
  } catch (error) {
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
