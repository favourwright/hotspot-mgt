/**
 * Signing in: checks the password, sets the session cookie, and answers with
 * the role and tenant the browser needs for its redirect.
 *
 * Also the one place two things happen that need a password in hand:
 *
 *  - An account imported from Firebase still carries Firebase's hash. It
 *    verified just now (lib/auth.ts), so it is replaced with Better Auth's
 *    own and never checked again.
 *  - The superadmin role is granted to the SUPERADMIN_EMAIL account, only
 *    once its address is confirmed (lib/superadmin-identity.ts). An
 *    unconfirmed one is left as it is, never demoted: what failed to confirm
 *    is our configuration, not the account (docs/auth-and-security.md).
 */

import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { and, eq, like } from "drizzle-orm";
import { isAPIError } from "better-auth/api";
import { hashPassword } from "better-auth/crypto";

import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { authAccount, users } from "@/lib/db-schema";
import { FIREBASE_HASH_PREFIX } from "@/lib/firebase-scrypt";
import { superadminIdentity } from "@/lib/superadmin-identity";
import { createCustomerProfile } from "@/lib/user-profile";
import { readUser } from "@/lib/user-row";
import { normalizeRole } from "@/lib/auth-claims";
import { readTenantRow } from "@/lib/tenant-row";
import { clientIp } from "@/lib/client-ip";
import { rateLimit } from "@/lib/rate-limit";
import { appRootDomain } from "@/lib/app-host";
import { LEGACY_SESSION_COOKIE } from "@/lib/session";

export const dynamic = "force-dynamic";

const Body = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(128),
});

/** A whole venue shares one public address (lib/client-ip.ts). */
const PER_ADDRESS = { max: 30, windowMs: 10 * 60_000 };
/** A person retrying a password, not a script walking through a list. */
const PER_EMAIL = { max: 10, windowMs: 10 * 60_000 };

function refuse(status: number, error: string, retryAfterMs?: number) {
  return NextResponse.json(
    { success: false, error },
    { status, headers: retryAfterMs ? { "Retry-After": String(Math.ceil(retryAfterMs / 1000)) } : undefined }
  );
}

export async function POST(request: NextRequest) {
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return refuse(400, "Invalid email or password");
  const { email, password } = parsed.data;

  // The address is hashed for the limiter key: lib/rate-limit.ts keeps keys
  // in memory, and a list of addresses people typed is not worth keeping.
  const emailKey = createHash("sha256").update(email).digest("hex").slice(0, 32);
  for (const [key, limit] of [
    [`sign-in:ip:${clientIp(request.headers)}`, PER_ADDRESS],
    [`sign-in:email:${emailKey}`, PER_EMAIL],
  ] as const) {
    const limited = rateLimit(key, limit);
    if (!limited.ok) {
      return refuse(429, "Too many attempts. Please wait a few minutes and try again.", limited.retryAfterMs);
    }
  }

  let signedIn;
  try {
    signedIn = await auth().api.signInEmail({ body: { email, password }, headers: request.headers });
  } catch (error) {
    // isAPIError, not instanceof: the production bundle can hold a second copy
    // of the class, and every wrong password came back as a 500 (2026-12-12).
    if (isAPIError(error) && (error.statusCode === 401 || error.statusCode === 400)) {
      return refuse(401, "Invalid email or password");
    }
    console.error("[sign-in] failed:", error instanceof Error ? error.message : error);
    return refuse(500, "Failed to sign in. Please try again.");
  }
  const uid = signedIn.user.id;

  // Firebase's hash has done its one job. Conditional on still being one, so
  // two sign-ins at once cannot write over each other's result.
  try {
    await db()
      .update(authAccount)
      .set({ password: await hashPassword(password) })
      .where(
        and(
          eq(authAccount.userId, uid),
          eq(authAccount.providerId, "credential"),
          like(authAccount.password, `${FIREBASE_HASH_PREFIX}%`)
        )
      );
  } catch (error) {
    // The old hash still works, so the next sign-in tries again.
    console.error(`[sign-in] could not replace the imported hash for ${uid}:`, error);
  }

  const { mayElevate } = superadminIdentity(
    { email: signedIn.user.email, email_verified: signedIn.user.emailVerified },
    process.env.SUPERADMIN_EMAIL || process.env.ADMIN_EMAIL
  );

  let profile = await readUser(uid);
  if (mayElevate && profile?.role !== "superadmin") {
    const row = { uid, email: signedIn.user.email, role: "superadmin", tenantId: profile?.tenantId ?? null };
    await db()
      .insert(users)
      .values(row)
      .onConflictDoUpdate({ target: users.uid, set: { role: "superadmin", updatedAt: new Date() } });
    profile = await readUser(uid);
  } else if (!profile) {
    // A login with no profile: make the customer one, as signup would have.
    await createCustomerProfile(uid, signedIn.user.email);
    profile = await readUser(uid);
  }

  const role = normalizeRole(profile?.role) ?? "customer";
  const tenantId = profile?.tenantId || null;
  const tenant = tenantId ? await readTenantRow(tenantId) : null;

  const response = NextResponse.json({
    success: true,
    data: { role, tenantId, tenantSlug: tenant?.slug ?? null },
  });
  // The Firebase session this browser may still carry, so it cannot outlive
  // the account it was signed into (lib/session.ts).
  for (const name of [LEGACY_SESSION_COOKIE, "session_present"]) {
    response.cookies.set(name, "", { path: "/", domain: appRootDomain() ?? undefined, maxAge: 0 });
  }
  return response;
}
