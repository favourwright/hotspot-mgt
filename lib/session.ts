import { cache } from "react";
import { cookies, headers } from "next/headers";
import { after } from "next/server";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { authUser, users } from "@/lib/db-schema";
import { normalizeRole, type UserRole } from "@/lib/auth-claims";

/**
 * Who is asking, for every page, route handler and API call: the session
 * cookie, then the profile row for role and tenant.
 *
 * Two queries per request (the session, then `users`), both by primary key.
 * Role and tenant are read fresh rather than carried in the cookie, so a
 * role change (onboarding, a superadmin edit) applies on the next request.
 *
 * A database that cannot be reached throws, and is never read as "signed
 * out": that sends a valid session back to /auth in a loop, which happened
 * once (docs/auth-and-security.md).
 */

export interface SessionUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  role: UserRole;
  tenantId: string | null;
  /** When this session was made by a real sign-in (re-auth checks use it). */
  signedInAt: Date;
}

/**
 * The Firebase session cookie, still accepted until it expires.
 *
 * Sessions minted before the move last 5 days and are checked with
 * firebase-admin (Auth, not Firestore), so nobody is signed out by the
 * switch. Remove this, `firebase-admin`, and its env vars once the window
 * has passed: phase 7 step 7 in docs/plans/supabase-migration.md.
 */
export const LEGACY_SESSION_COOKIE = "session";

async function legacyIdentity(): Promise<{ uid: string; signedInAt: Date } | null> {
  const value = (await cookies()).get(LEGACY_SESSION_COOKIE)?.value;
  if (!value || !process.env.FIREBASE_ADMIN_PROJECT_ID) return null;
  try {
    const { getAuth } = await import("firebase-admin/auth");
    const { getApps } = await import("firebase-admin/app");
    await import("@/lib/firebase-admin");
    const app = getApps()[0];
    if (!app) return null;
    const decoded = await getAuth(app).verifySessionCookie(value, true);
    return { uid: decoded.uid, signedInAt: new Date(decoded.auth_time * 1000) };
  } catch {
    return null;
  }
}

async function loginOf(uid: string) {
  const [row] = await db()
    .select({ email: authUser.email, emailVerified: authUser.emailVerified })
    .from(authUser)
    .where(eq(authUser.id, uid));
  return row ?? null;
}

/** The signed-in account for this request, or null. Read once per request. */
export const getSessionUser = cache(async (): Promise<SessionUser | null> => {
  const requestHeaders = await headers();
  const session = await auth().api.getSession({ headers: requestHeaders });

  let identity: { uid: string; email: string; emailVerified: boolean; signedInAt: Date } | null = null;
  if (session) {
    identity = {
      uid: session.user.id,
      email: session.user.email,
      emailVerified: session.user.emailVerified,
      signedInAt: session.session.createdAt,
    };
  } else {
    const legacy = await legacyIdentity();
    const login = legacy && (await loginOf(legacy.uid));
    if (legacy && login) identity = { uid: legacy.uid, ...login, signedInAt: legacy.signedInAt };
  }
  if (!identity) return null;

  const [profile] = await db()
    .select({ role: users.role, tenantId: users.tenantId, lastSeenAt: users.lastSeenAt })
    .from(users)
    .where(eq(users.uid, identity.uid));

  if (!profile) {
    // A login with no profile: the step that makes it never ran. Refusing
    // it is what stopped buyers at gex on 2026-11-29; make the customer
    // profile now instead, as signup would have.
    const { createCustomerProfile } = await import("@/lib/user-profile");
    const outcome = await createCustomerProfile(identity.uid, identity.email);
    console.warn(`[auth] ${identity.uid} had no profile; ${outcome === "created" ? "created it" : "another request created it"}`);
    return { ...identity, role: "customer", tenantId: null };
  }

  if (!profile.lastSeenAt || Date.now() - profile.lastSeenAt.getTime() > LAST_SEEN_RESOLUTION_MS) {
    recordLastSeen(identity.uid);
  }

  return {
    ...identity,
    role: normalizeRole(profile.role) ?? "customer",
    tenantId: profile.tenantId || null,
  };
});

/**
 * How fresh `users.last_seen_at` is kept. An hour is all /superadmin/users
 * needs ("active in the last 7 days") and keeps the write to about one per
 * account per hour, not one per request.
 */
const LAST_SEEN_RESOLUTION_MS = 60 * 60 * 1000;

/**
 * Stamps the account as seen, after the response: never on the request's
 * path, and a failure only logs. The read above already decided it is
 * stale; the `where` repeats that so concurrent requests in the same hour
 * write once.
 */
function recordLastSeen(uid: string): void {
  try {
    after(async () => {
      try {
        await db()
          .update(users)
          .set({ lastSeenAt: sql`now()` })
          .where(
            and(
              eq(users.uid, uid),
              or(isNull(users.lastSeenAt), lt(users.lastSeenAt, sql`now() - interval '1 hour'`)),
            ),
          );
      } catch (error) {
        console.warn(`[auth] could not record last seen for ${uid}: ${String(error)}`);
      }
    });
  } catch {
    // Outside a request (a script): there is no visit to record.
  }
}
