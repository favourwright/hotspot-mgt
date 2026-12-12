import { db } from "@/lib/db";
import { users } from "@/lib/db-schema";
import { notifyCustomerWelcome } from "@/lib/notifications";
import type { SignupOrigin } from "@/lib/signup-origin";

/**
 * Creates the profile row for a new customer, then the welcome email.
 *
 * Every place an account can come into being without a profile goes through
 * here, so the two cannot drift apart: `/api/auth/signup` (the normal way)
 * and lib/session.ts (a valid login with no profile at all, which is how
 * buyers at gex were refused on 2026-11-29: Firebase had made their login and
 * the browser's second call, the one that made the profile, never arrived).
 *
 * An insert that does nothing on conflict: two of those callers can race for
 * the same new account, and only the one whose row lands sends the welcome
 * email. The other gets "exists" and does nothing, because the winner
 * already did it.
 *
 * `origin` is where the account was made, and only /api/auth/signup knows
 * it: the other callers make a profile for a login made earlier, somewhere
 * else, so they pass nothing rather than the wrong place.
 *
 * Only ever a customer. Owner and superadmin are reached from a customer
 * profile by onboarding and by the superadmin check at sign-in, both of which
 * check what they grant; a profile made here grants nothing.
 */
export async function createCustomerProfile(
  uid: string,
  email: string,
  origin?: SignupOrigin
): Promise<"created" | "exists"> {
  const made = await db()
    .insert(users)
    .values({
      uid,
      email,
      role: "customer",
      tenantId: null,
      signupTenantId: origin?.tenantId ?? null,
      signupLocationId: origin?.locationId ?? null,
      signupChannel: origin?.channel ?? null,
    })
    .onConflictDoNothing()
    .returning({ uid: users.uid });
  if (made.length === 0) return "exists";

  // Never throws (docs/emails.md), so a mail outage cannot undo a signup.
  await notifyCustomerWelcome(email);
  return "created";
}
