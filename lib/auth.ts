import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { nextCookies } from "better-auth/next-js";
import { db } from "@/lib/db";
import { authAccount, authSession, authUser, authVerification } from "@/lib/db-schema";
import { appRootDomain } from "@/lib/app-host";
import { isFirebaseHash, verifyStoredFirebaseHash } from "@/lib/firebase-scrypt";

/**
 * The login: Better Auth, email and password only, on our own tables.
 *
 * Every call goes through `auth().api` from server code. The HTTP handler is
 * deliberately not mounted, so none of Better Auth's endpoints are reachable
 * from outside: the browser talks to our own routes under /api/auth, which
 * keep the rate limits, the one-request signup and the emails they always had.
 *
 * Role and tenant are not here. They are on `users` (the profile), read per
 * request by lib/session.ts, so a role change takes effect on the next request
 * with nothing to refresh.
 *
 * One cookie for the apex and every tenant subdomain, the same reach the
 * Firebase session cookie had (docs/auth-and-security.md).
 */

function appUrl(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000").replace(/\/$/, "");
}

/** Session lifetime, rolled forward at most once a day while in use. */
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

function createAuth() {
  const root = appRootDomain();
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret && process.env.NODE_ENV === "production") {
    throw new Error("BETTER_AUTH_SECRET is not set");
  }

  return betterAuth({
    appName: "OgaWiFi",
    baseURL: appUrl(),
    // A fixed value only outside production, where nothing real is signed.
    secret: secret || "development-only-secret-not-for-production-use",
    database: drizzleAdapter(db(), {
      provider: "pg",
      schema: {
        user: authUser,
        session: authSession,
        account: authAccount,
        verification: authVerification,
      },
    }),
    trustedOrigins: root ? [`https://${root}`, `https://*.${root}`] : [appUrl()],
    emailAndPassword: {
      enabled: true,
      // Firebase's minimum, so no existing password is suddenly too short.
      minPasswordLength: 6,
      maxPasswordLength: 128,
      autoSignIn: true,
      revokeSessionsOnPasswordReset: true,
      password: {
        hash: hashPassword,
        // An imported account still carries Firebase's hash until its first
        // sign-in, which replaces it (app/api/auth/sign-in/route.ts).
        verify: async ({ hash, password }) =>
          isFirebaseHash(hash) ? verifyStoredFirebaseHash(hash, password) : verifyPassword({ hash, password }),
      },
    },
    session: {
      expiresIn: SESSION_MAX_AGE_SECONDS,
      updateAge: 60 * 60 * 24,
    },
    // Ours, per route, in lib/rate-limit.ts: Better Auth's only covers its
    // HTTP endpoints, which are not mounted.
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    advanced: {
      cookiePrefix: "ogawifi",
      useSecureCookies: appUrl().startsWith("https://"),
      crossSubDomainCookies: root ? { enabled: true, domain: root } : undefined,
    },
    // Must stay last: applies Set-Cookie from auth.api calls in route handlers.
    plugins: [nextCookies()],
  });
}

type Auth = ReturnType<typeof createAuth>;

const globalForAuth = globalThis as unknown as { hotspotAuth?: Auth };

/** The Better Auth instance, created on first use. */
export function auth(): Auth {
  globalForAuth.hotspotAuth ??= createAuth();
  return globalForAuth.hotspotAuth;
}
