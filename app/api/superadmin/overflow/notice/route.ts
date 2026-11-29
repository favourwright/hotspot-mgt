/**
 * POST /api/superadmin/overflow/notice: sends the overflow notice to the named
 * tenants, or with `dryRun` returns what each would be told and writes nothing
 * (lib/overflow-notice.ts). Superadmin only. One tenant's failure is reported
 * in its result and does not stop the rest.
 */
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { handleAuthError, verifySuperAdmin } from "@/lib/auth-helpers";
import { sendOverflowNotice } from "@/lib/overflow-notice";

const bodySchema = z.object({
  tenantIds: z.array(z.string().min(1)).min(1).max(200),
  dryRun: z.boolean().default(true),
});

export async function POST(request: NextRequest) {
  try {
    const admin = await verifySuperAdmin(request.headers.get("authorization"));
    const validation = bodySchema.safeParse(await request.json());
    if (!validation.success) {
      return NextResponse.json({ success: false, error: validation.error.issues[0].message }, { status: 400 });
    }
    const { tenantIds, dryRun } = validation.data;
    const results = [];
    // One at a time: each sends an email, and a burst would trip Mailtrap.
    for (const tenantId of tenantIds) {
      try {
        const outcome = await sendOverflowNotice({ tenantId, by: admin.uid, dryRun });
        results.push({ tenantId, ...outcome });
      } catch (error) {
        console.error(`[overflow-notice] ${tenantId} failed:`, error);
        results.push({ tenantId, status: "error", error: String(error) });
      }
    }
    return NextResponse.json({ success: true, data: { dryRun, results } });
  } catch (error) {
    console.error("POST overflow notice error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
