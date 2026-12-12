/**
 * Creating an account, in one request: the login, the profile, and the
 * session cookie the browser is then signed in with.
 *
 * This used to be two requests from the browser: Firebase made the login, then
 * `/api/auth/register` made the profile. Anything that ended the page between
 * the two (a dropped connection behind a busy hotspot, a navigation, a closed
 * captive-portal sheet) left a login with no profile, signed in and unable to
 * buy. Five accounts at gex were left that way on 2026-11-29, one person three
 * times over. Here either both exist or neither does: a profile that cannot be
 * written takes the login back out with it.
 *
 * A retry after a lost answer finds the account already made and gets
 * `EMAIL_EXISTS`; the form then signs in with the same password, which is the
 * account it just made. See components/auth/register-form.tsx.
 *
 * Always a customer. Becoming an owner (onboarding) or the superadmin
 * (/api/auth/sign-in, which needs a verified address) happens later and is
 * checked there.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { isAPIError } from "better-auth/api";

import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { authUser } from "@/lib/db-schema";
import { createCustomerProfile } from "@/lib/user-profile";
import { resolveSignupOrigin } from "@/lib/signup-origin";
import { clientIp } from "@/lib/client-ip";
import { rateLimit } from "@/lib/rate-limit";

const signupSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  // Firebase's minimum, kept (lib/auth.ts). The upper bound only stops a megabyte body.
  password: z.string().min(6).max(128),
  /** The page the form returns to: attribution only (lib/signup-origin.ts). Bad values are dropped, never refused. */
  next: z.string().max(2048).nullish().catch(null),
});

/**
 * A whole venue shares one public address (lib/client-ip.ts), and on
 * 2026-11-29 gex saw a signup every few minutes from one Starlink address.
 * Generous for that, tight for a script.
 */
const PER_ADDRESS = { max: 30, windowMs: 10 * 60_000 };
/** A person retrying, not a script walking through passwords. */
const PER_EMAIL = { max: 6, windowMs: 10 * 60_000 };

function refuse(status: number, code: string, error: string, retryAfterMs?: number) {
  return NextResponse.json(
    { success: false, code, error },
    {
      status,
      headers: retryAfterMs ? { "Retry-After": String(Math.ceil(retryAfterMs / 1000)) } : undefined,
    }
  );
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  const parsed = signupSchema.safeParse(body);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    return field === "password"
      ? refuse(400, "WEAK_PASSWORD", "Password must be at least 6 characters")
      : refuse(400, "INVALID_EMAIL", "Invalid email address");
  }
  const { email, password, next } = parsed.data;

  for (const [key, limit] of [
    [`signup:ip:${clientIp(request.headers)}`, PER_ADDRESS],
    [`signup:email:${email}`, PER_EMAIL],
  ] as const) {
    const limited = rateLimit(key, limit);
    if (!limited.ok) {
      return refuse(429, "RATE_LIMITED", "Too many attempts. Please wait a few minutes and try again.", limited.retryAfterMs);
    }
  }

  let uid: string;
  try {
    // Signs the browser in too (autoSignIn): the session cookie is on this answer.
    uid = (await auth().api.signUpEmail({ body: { email, password, name: "" }, headers: request.headers })).user.id;
  } catch (error) {
    // isAPIError, not instanceof: see app/api/auth/sign-in/route.ts.
    if (isAPIError(error)) {
      const code = (error.body as { code?: string } | undefined)?.code ?? "";
      if (code.includes("ALREADY_EXISTS")) {
        return refuse(409, "EMAIL_EXISTS", "An account with this email already exists");
      }
      if (code.includes("PASSWORD")) return refuse(400, "WEAK_PASSWORD", "Password must be at least 6 characters");
      if (code.includes("EMAIL")) return refuse(400, "INVALID_EMAIL", "Invalid email address");
    }
    console.error(`[signup] sign-up failed: ${(error as Error).message}`);
    return refuse(500, "SIGNUP_FAILED", "We couldn't create your account. Please try again.");
  }

  try {
    const origin = await resolveSignupOrigin({ host: request.headers.get("host"), next: next ?? null });
    await createCustomerProfile(uid, email, origin);
  } catch (error) {
    // No half-made account: take the login back out (its session goes with
    // it), so a second try starts clean rather than finding an email that
    // "already exists" with no profile.
    console.error(`[signup] profile for ${uid} failed, removing the login: ${(error as Error).message}`);
    await db()
      .delete(authUser)
      .where(eq(authUser.id, uid))
      .catch((deleteError: Error) =>
        // Rare, and repaired anyway: lib/session.ts makes the missing profile
        // the first time this login is used.
        console.error(`[signup] could not remove ${uid}: ${deleteError.message}`)
      );
    return refuse(500, "SIGNUP_FAILED", "We couldn't create your account. Please try again.");
  }

  return NextResponse.json({ success: true, data: { role: "customer" } });
}
