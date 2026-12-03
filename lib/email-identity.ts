/**
 * Changing the address an account is reached at, and proving it works.
 *
 * ## The one rule everything here follows
 *
 * **Never require control of the old mailbox.** Not controlling it is the
 * single commonest reason to want the change - someone typed `gmial.com` at
 * signup and has been unreachable ever since. A flow that confirms on the old
 * address permanently traps exactly the people it exists to help, so the
 * confirmation link goes to the NEW address and the old one is only ever
 * notified, never consulted.
 *
 * Firebase sends its own revocation mail to the old address when a change
 * commits (`RECOVER_EMAIL`), which is the right shape: a safety net that
 * cannot block anything.
 *
 * ## Why the links are minted here rather than in the browser
 *
 * The client SDK has `verifyBeforeUpdateEmail`, and it works - but it sends
 * through Firebase's own template and sender, which would make the one email
 * that establishes trust the only unbranded one we send. The Admin SDK's
 * `generateVerifyAndChangeEmailLink` hands us the link instead, so Firebase
 * keeps ownership of the token and the catalog keeps ownership of the
 * presentation.
 *
 * That trade has a cost worth knowing: the client SDK refuses a stale session
 * with `auth/requires-recent-login`, and the Admin SDK does not. Re-auth is
 * therefore ours to enforce - see `requireRecentLogin` below. A password
 * dialog that only exists in the UI would be decoration.
 */

import { and, eq, ne } from "drizzle-orm";
import { adminAuth } from "@/lib/firebase-admin";
import { db } from "@/lib/db";
import { customers, tenants, users } from "@/lib/db-schema";
import { readUser } from "@/lib/user-row";
import { AuthError } from "@/lib/auth-helpers";
import { ownActionLink } from "@/lib/action-link";

/**
 * How recently the caller must have proved they know the password.
 *
 * Long enough to read a dialog and type carefully, short enough that a device
 * left unlocked on a table is not a standing authorisation to move the
 * account's recovery address somewhere else.
 */
const RECENT_LOGIN_MS = 5 * 60 * 1000;

function appBase(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || "").replace(/\/$/, "");
}

/**
 * Where every Firebase action link lands.
 *
 * Meant to be set once on the project (`notification.sendEmail.callbackUri`,
 * see `npm run auth:action-url`), which Google currently refuses. Every link
 * we send ourselves is moved here by `ownActionLink` instead, so the
 * setting now only matters for the mail Firebase still sends itself. Kept
 * here so the value has one definition that the script, the docs, the
 * rewrite and the handler all agree on.
 *
 * The apex, always, and never a tenant subdomain: Firebase's authorized-domain
 * list takes no wildcards (docs/domain-and-tls.md), so a per-tenant host could
 * never be listed. One fixed URL is authorised once and works for every
 * tenant. Getting back to a subdomain afterwards is our own redirect, not
 * Firebase's.
 */
export function actionHandlerUrl(): string {
  return `${appBase()}/auth/action`;
}

/**
 * Where the user goes *after* the action completes.
 *
 * `ActionCodeSettings.url` is the **continue** URL, not the action handler -
 * two different things that are easy to conflate, and conflating them points
 * the "Continue" button back at the handler with no code in the query string,
 * where it correctly reports the link as incomplete. The handler is the
 * project-level `callbackUri`; this is only a destination.
 *
 * It has to be an authorized domain, which rules out a tenant subdomain and
 * leaves the apex. `/auth` rather than the root because the common case is
 * someone who just confirmed an address and now wants to sign in with it.
 */
export function continueUrl(): string {
  return `${appBase()}/auth`;
}

/**
 * Verifies a bearer token and returns the caller, including `auth_time`.
 *
 * `verifyAuthToken` in lib/auth-helpers.ts resolves role and tenant but drops
 * the raw claims, and `auth_time` is the one thing this feature cannot do
 * without, so it decodes the token itself rather than widening that helper
 * for a single caller.
 */
export async function verifyCaller(authHeader: string | null): Promise<{
  uid: string;
  email: string;
  authTime: number;
}> {
  if (!authHeader?.startsWith("Bearer ")) {
    throw new AuthError("Missing or invalid authorization header", 401);
  }
  try {
    const decoded = await adminAuth.verifyIdToken(authHeader.split("Bearer ")[1]);
    return {
      uid: decoded.uid,
      email: decoded.email ?? "",
      authTime: decoded.auth_time,
    };
  } catch (error) {
    if (error instanceof AuthError) throw error;
    throw new AuthError("Invalid or expired token", 401);
  }
}

/**
 * Rejects a caller whose session is older than RECENT_LOGIN_MS.
 *
 * `auth_time` is when the user last actually authenticated, and - unlike
 * `iat` - a token refresh does not move it. So this cannot be satisfied by
 * calling `getIdToken(true)`; only a real `reauthenticateWithCredential` will
 * do it, which is the point.
 */
export function requireRecentLogin(authTimeSeconds: number): void {
  const age = Date.now() - authTimeSeconds * 1000;
  if (age > RECENT_LOGIN_MS) {
    throw new AuthError(
      "Please enter your password again to confirm this change.",
      // 401 rather than 403: the caller can fix this and retry, which is
      // exactly what the re-auth dialog does.
      401
    );
  }
}

/** A verification link for the address the account already has. */
export async function verificationLink(email: string): Promise<string> {
  const link = await adminAuth.generateEmailVerificationLink(email, {
    url: continueUrl(),
    handleCodeInApp: false,
  });
  return ownActionLink(link, actionHandlerUrl());
}

/** A link that commits a change to `newEmail` when it is clicked. */
export async function changeEmailLink(
  currentEmail: string,
  newEmail: string
): Promise<string> {
  const link = await adminAuth.generateVerifyAndChangeEmailLink(currentEmail, newEmail, {
    url: continueUrl(),
    handleCodeInApp: false,
  });
  return ownActionLink(link, actionHandlerUrl());
}

/**
 * A password reset link, or null when no account has this address.
 *
 * Null rather than a throw because the caller must answer a stranger exactly
 * as it answers an account holder; see app/api/auth/password-reset.
 */
export async function passwordResetLink(email: string): Promise<string | null> {
  // Looked up first because minting cannot tell us. With Firebase's email
  // enumeration protection on, generatePasswordResetLink for an unknown
  // address gets a 200 with no link in it and surfaces that as
  // `auth/internal-error`, indistinguishable from a real outage. Found by
  // running the route against the live project, not from the docs.
  try {
    await adminAuth.getUserByEmail(email);
  } catch (error) {
    if ((error as { code?: string }).code === "auth/user-not-found") return null;
    throw error;
  }

  const link = await adminAuth.generatePasswordResetLink(email, {
    url: continueUrl(),
    handleCodeInApp: false,
  });
  return ownActionLink(link, actionHandlerUrl());
}

/**
 * Has Firebase send its own password reset email, from the server.
 *
 * The fallback for when ours could not go: the same Identity Toolkit call the
 * browser's `sendPasswordResetEmail()` makes, so the worst case is exactly
 * what every reset was before (Firebase's sender and its own landing page),
 * never a reset that silently went nowhere. Made from here rather than by
 * telling the browser to do it, because a response that said "ours failed"
 * would only ever be given for an address that has an account.
 */
export async function firebaseSendsPasswordReset(email: string): Promise<boolean> {
  const apiKey = process.env.NEXT_PUBLIC_FIREBASE_API_KEY;
  if (!apiKey) return false;
  try {
    const response = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestType: "PASSWORD_RESET", email }),
        signal: AbortSignal.timeout(10_000),
      }
    );
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Brings our copies of an email address back in line with Firebase Auth.
 *
 * Firebase Auth is the only authority here. A change commits when the user
 * clicks a link, possibly on a different device, possibly signed out - so
 * there is no moment we can rely on to write the copies, and this instead
 * reads the truth and reconciles whatever it finds. Safe to call at any time,
 * writes nothing when nothing differs.
 *
 * ## What deliberately does not follow the change
 *
 * `Voucher.userEmail` and `Payment.userEmail` are a record of who bought
 * what, at the address they bought it under. Rewriting them would quietly
 * revise history - the same reasoning that forbids deleting a voucher
 * document to clear reconciliation drift (lib/hotspot-users.ts). A receipt
 * that no longer matches the one the gateway sent is worse than one addressed to
 * an address the customer has since left.
 */
export async function reconcileEmail(uid: string): Promise<{
  email: string;
  updated: string[];
}> {
  const user = await adminAuth.getUser(uid);
  const email = user.email ?? "";
  const updated: string[] = [];

  if (!email) return { email, updated };

  // Each write is conditional on the copy differing, so a sign-in whose
  // address has not changed writes nothing.
  const fixedUser = await db()
    .update(users)
    .set({ email, updatedAt: new Date() })
    .where(and(eq(users.uid, uid), ne(users.email, email)))
    .returning({ tenantId: users.tenantId });
  if (fixedUser.length > 0) updated.push("users");

  const tenantId = fixedUser[0]?.tenantId ?? (await readUser(uid))?.tenantId;
  if (tenantId) {
    const fixedTenant = await db()
      .update(tenants)
      .set({ ownerEmail: email, updatedAt: new Date() })
      .where(and(eq(tenants.id, tenantId), ne(tenants.ownerEmail, email)))
      .returning({ id: tenants.id });
    if (fixedTenant.length > 0) updated.push("tenants");
  }

  // A customer can have bought from several tenants: every one of their
  // customer rows. This copy only affects a name in a tenant's customer
  // list, so a failure here must not fail the reconcile.
  try {
    const fixedCustomers = await db()
      .update(customers)
      .set({ email })
      .where(and(eq(customers.uid, uid), ne(customers.email, email)))
      .returning({ tenantId: customers.tenantId });
    for (const row of fixedCustomers) updated.push(`customers/${row.tenantId}`);
  } catch (error) {
    console.error("[email-identity] customer reconcile skipped:", error);
  }

  return { email, updated };
}

/** Everything a tenant-aware verification email needs, or null for a customer. */
export async function tenantIdForUser(uid: string): Promise<string | null> {
  return (await readUser(uid))?.tenantId || null;
}
