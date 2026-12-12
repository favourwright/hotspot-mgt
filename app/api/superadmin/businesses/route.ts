/**
 * Businesses for the "joined via" picker on /superadmin/users: a search
 * (`q`), the most-signups default (no `q`), or one business by `id` for a
 * link that arrived with `?via=`. Superadmin only.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleAuthError, verifySuperAdmin } from "@/lib/auth-helpers";
import { getJoinedViaOption, searchJoinedVia } from "@/lib/platform-users";

const paramsSchema = z.object({
  q: z.string().max(100).nullable().default(null),
  id: z.string().max(100).nullable().default(null),
});

export async function GET(request: NextRequest) {
  try {
    await verifySuperAdmin(request.headers.get("authorization"));

    const url = request.nextUrl.searchParams;
    const parsed = paramsSchema.safeParse({ q: url.get("q"), id: url.get("id") });
    if (!parsed.success) {
      return NextResponse.json({ success: false, error: parsed.error.issues[0].message }, { status: 400 });
    }

    const { q, id } = parsed.data;
    const businesses = id
      ? [await getJoinedViaOption(id)].filter((b) => b !== null)
      : await searchJoinedVia(q);

    return NextResponse.json({ success: true, data: { businesses } });
  } catch (error) {
    console.error("GET superadmin businesses error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
