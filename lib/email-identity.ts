/**
 * Changing the address an account is reached at, proving it works, and
 * resetting a password: the links we email and what spending them does.
 *
 * ## The one rule everything here follows
 *
 * **Never require control of the old mailbox.** Not controlling it is the
 * single commonest reason to want the change - someone typed `gmial.com` at
 * signup and has been unreachable ever since. A flow that confirms on the old
 * address permanently traps exactly the people it exists to help, so the
 * confirmation link goes to the NEW address and the old one is only ever
 * notified (`account.email_changed`), never consulted.
 *
 * ## The links
 *
 * Our own single-use tokens (lib/auth-tokens.ts), on our own page
 * (`/auth/action`, which keeps the `mode` and `oobCode` parameters Firebase's
 * links used). Starting a change needs the account's password in the same
 * request: a stolen session alone cannot move the recovery address and then
 * reset the password to complete a takeover.
 */

import { and, eq, ne } from "drizzle-orm";
import { hashPassword } from "better-auth/crypto";
import { db } from "@/lib/db";
import { authAccount, authSession, authUser, customers, tenants, users } from "@/lib/db-schema";
import { readUser } from "@/lib/user-row";
import { auth } from "@/lib/auth";
import { consumeToken, createToken, peekToken } from "@/lib/auth-tokens";
import { isUniqueViolation, newId } from "@/lib/db-rows";

function appBase(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || "").replace(/\/$/, "");
}

/**
 * Where every link lands: the apex, always, so one page serves every tenant.
 * Getting back to a subdomain afterwards is the page's own redirect.
 */
export function actionHandlerUrl(): string {
  return `${appBase()}/auth/action`;
}

/** Where the user goes after the action completes: sign-in, the common next step. */
export function continueUrl(): string {
  return `${appBase()}/auth`;
}

function actionLink(mode: "verifyEmail" | "verifyAndChangeEmail" | "resetPassword", token: string): string {
  const url = new URL(actionHandlerUrl());
  url.searchParams.set("mode", mode);
  url.searchParams.set("oobCode", token);
  url.searchParams.set("continueUrl", continueUrl());
  return url.toString();
}

/** The login with this address, or null. Emails are stored lowercased. */
export async function loginByEmail(email: string): Promise<{ id: string; email: string; emailVerified: boolean } | null> {
  const [row] = await db()
    .select({ id: authUser.id, email: authUser.email, emailVerified: authUser.emailVerified })
    .from(authUser)
    .where(eq(authUser.email, email.trim().toLowerCase()));
  return row ?? null;
}

/** The login itself, by uid. */
export async function loginById(uid: string): Promise<{ email: string; emailVerified: boolean } | null> {
  const [row] = await db()
    .select({ email: authUser.email, emailVerified: authUser.emailVerified })
    .from(authUser)
    .where(eq(authUser.id, uid));
  return row ?? null;
}

/** Whether `password` is this account's password (Firebase hashes included, lib/auth.ts). */
export async function checkPassword(uid: string, password: string): Promise<boolean> {
  const [row] = await db()
    .select({ password: authAccount.password })
    .from(authAccount)
    .where(and(eq(authAccount.userId, uid), eq(authAccount.providerId, "credential")));
  if (!row?.password) return false;
  const ctx = await auth().$context;
  return ctx.password.verify({ hash: row.password, password });
}

/** A verification link for the address the account already has. */
export async function verificationLink(uid: string, email: string): Promise<string> {
  return actionLink("verifyEmail", await createToken("verify-email", { uid, email }));
}

export class EmailInUse extends Error {}

/** A link that commits a change to `newEmail` when it is clicked. Throws EmailInUse. */
export async function changeEmailLink(uid: string, currentEmail: string, newEmail: string): Promise<string> {
  if (await loginByEmail(newEmail)) throw new EmailInUse();
  return actionLink(
    "verifyAndChangeEmail",
    await createToken("change-email", { uid, email: currentEmail, newEmail })
  );
}

/**
 * A password reset link, or null when no account has this address.
 *
 * Null rather than a throw because the caller must answer a stranger exactly
 * as it answers an account holder; see app/api/auth/password-reset.
 */
export async function passwordResetLink(email: string): Promise<string | null> {
  const login = await loginByEmail(email);
  if (!login) return null;
  return actionLink("resetPassword", await createToken("reset-password", { uid: login.id, email: login.email }));
}

export type ActionOutcome =
  | { ok: true; email: string; previousEmail?: string }
  | { ok: false; reason: "invalid" | "in-use" };

/** Spends a verification link. */
export async function applyEmailVerification(token: string): Promise<ActionOutcome> {
  const value = await consumeToken("verify-email", token);
  if (!value) return { ok: false, reason: "invalid" };
  // Only the address the link was sent to: one changed since then stays unverified.
  const done = await db()
    .update(authUser)
    .set({ emailVerified: true })
    .where(and(eq(authUser.id, value.uid), eq(authUser.email, value.email)))
    .returning({ email: authUser.email });
  return done.length ? { ok: true, email: value.email } : { ok: false, reason: "invalid" };
}

/** Spends a change-email link: the address changes, and counts as confirmed. */
export async function applyEmailChange(token: string): Promise<ActionOutcome> {
  const value = await consumeToken("change-email", token);
  if (!value) return { ok: false, reason: "invalid" };
  try {
    const done = await db()
      .update(authUser)
      .set({ email: value.newEmail, emailVerified: true })
      .where(and(eq(authUser.id, value.uid), eq(authUser.email, value.email)))
      .returning({ email: authUser.email });
    if (!done.length) return { ok: false, reason: "invalid" };
  } catch (error) {
    // Taken by another account since the link was sent.
    if (isUniqueViolation(error)) return { ok: false, reason: "in-use" };
    throw error;
  }
  await reconcileEmail(value.uid);
  return { ok: true, email: value.newEmail, previousEmail: value.email };
}

/** The address a reset link is for, without spending it, so the page can show it. */
export async function peekPasswordReset(token: string): Promise<string | null> {
  return (await peekToken("reset-password", token))?.email ?? null;
}

/**
 * Spends a reset link: the new password, and every session of the account
 * ended, so whoever prompted the reset is signed out too.
 */
export async function applyPasswordReset(token: string, newPassword: string): Promise<ActionOutcome> {
  const value = await consumeToken("reset-password", token);
  if (!value) return { ok: false, reason: "invalid" };
  const password = await hashPassword(newPassword);
  await db().transaction(async (tx) => {
    const updated = await tx
      .update(authAccount)
      .set({ password })
      .where(and(eq(authAccount.userId, value.uid), eq(authAccount.providerId, "credential")))
      .returning({ id: authAccount.id });
    if (!updated.length) {
      await tx.insert(authAccount).values({
        id: newId(),
        accountId: value.uid,
        providerId: "credential",
        userId: value.uid,
        password,
      });
    }
    await tx.delete(authSession).where(eq(authSession.userId, value.uid));
  });
  return { ok: true, email: value.email };
}

/**
 * Brings our copies of an email address back in line with the login.
 *
 * The login (`auth_user`) is the only authority here. Called when a change
 * commits; reads the truth and reconciles whatever it finds, so it is safe to
 * call at any time and writes nothing when nothing differs.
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
  const email = (await loginById(uid))?.email ?? "";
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
