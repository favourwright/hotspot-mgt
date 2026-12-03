import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { appRootDomain } from "@/lib/app-host";
import { LEGACY_SESSION_COOKIE } from "@/lib/session";

export const dynamic = "force-dynamic";

/**
 * Signing out: ends the session in the database and clears its cookie, on
 * the apex and every tenant subdomain at once (the cookie is domain-wide).
 *
 * The Firebase cookies a browser may still carry from before the move are
 * cleared in the same answer, or a sign-out would leave that older session
 * signed in until it expired (lib/session.ts).
 */
export async function DELETE(request: NextRequest) {
  try {
    await auth().api.signOut({ headers: request.headers });
  } catch (error) {
    // No session to end is still a sign-out; the cookies below go either way.
    console.warn("[sign-out]", error instanceof Error ? error.message : error);
  }
  const response = NextResponse.json({ success: true });
  // The domain must match the one it was set with, or the browser keeps the
  // original cookie and sign-out silently does nothing.
  for (const name of [LEGACY_SESSION_COOKIE, "session_present"]) {
    response.cookies.set(name, "", { path: "/", domain: appRootDomain() ?? undefined, maxAge: 0 });
  }
  return response;
}
