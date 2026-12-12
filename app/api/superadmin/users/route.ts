/**
 * Pages and counts for /superadmin/users.
 *
 * The page server-renders page one, so this serves everything after it:
 * turning a page, changing a filter, a search. Superadmin only, checked here
 * as well as on the page: the page's guard does not cover a direct request.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handleAuthError, verifySuperAdmin } from "@/lib/auth-helpers";
import { countUsers, queryUsers, USER_ROLE_FILTERS, USER_SEGMENTS, USER_SORTS, USERS_PAGE_SIZE } from "@/lib/platform-users";

const paramsSchema = z.object({
  role: z.enum(USER_ROLE_FILTERS).nullable().default(null),
  segment: z.enum(USER_SEGMENTS).nullable().default(null),
  q: z.string().trim().max(254).nullable().default(null),
  /** A tenant id: accounts made at that business. */
  via: z.string().max(100).nullable().default(null),
  sort: z.enum(USER_SORTS).nullable().default(null),
  cursor: z.string().max(200).nullable().default(null),
});

export async function GET(request: NextRequest) {
  try {
    await verifySuperAdmin(request.headers.get("authorization"));

    const url = request.nextUrl.searchParams;
    const parsed = paramsSchema.safeParse({
      role: url.get("role"),
      segment: url.get("segment"),
      q: url.get("q"),
      via: url.get("via"),
      sort: url.get("sort"),
      cursor: url.get("cursor"),
    });
    if (!parsed.success) {
      return NextResponse.json({ success: false, error: parsed.error.issues[0].message }, { status: 400 });
    }

    const { role, segment, q, via, sort, cursor } = parsed.data;
    const filters = { role, segment, joinedVia: via, search: q || null };

    const [page, count] = await Promise.all([
      // A cursor belongs to one sort; the client starts over when it changes.
      queryUsers({ filters, sort: sort ?? "newest", cursor }),
      // First page only: turning a page does not change the count.
      cursor ? Promise.resolve(null) : countUsers(filters),
    ]);

    return NextResponse.json({
      success: true,
      data: { users: page.users, nextCursor: page.nextCursor, count, pageSize: USERS_PAGE_SIZE },
    });
  } catch (error) {
    console.error("GET superadmin users error:", error);
    const { message, status } = handleAuthError(error);
    return NextResponse.json({ success: false, error: message }, { status });
  }
}
