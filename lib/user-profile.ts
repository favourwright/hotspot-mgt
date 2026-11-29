import { FieldValue } from "firebase-admin/firestore";

import { adminDb } from "@/lib/firebase-admin";
import { COLLECTIONS } from "@/lib/firebase-collections";
import { syncUserClaims } from "@/lib/auth-claims-admin";
import { notifyCustomerWelcome } from "@/lib/notifications";

/**
 * Creates `users/{uid}` for a new customer: the document, the custom claims
 * and the welcome email, in that order.
 *
 * Every place an account can come into being without a profile goes through
 * here, so the three cannot drift apart: `/api/auth/signup` (the normal way),
 * `/api/auth/register` (a sign-in that finds no document) and
 * `verifyAuthToken` (a valid login with no document at all, which is how
 * buyers at gex were refused on 2026-11-29: Firebase had made their login and
 * the browser's second call, the one that made the profile, never arrived).
 *
 * `create()`, not `set()`: two of those callers can race for the same new
 * account, and only the one whose write lands sends the welcome email. The
 * other gets "exists" and does nothing, because the winner already did it.
 *
 * Only ever a customer. Owner and superadmin are reached from a customer
 * document by onboarding and by `/api/auth/register`, both of which check
 * what they grant; a profile made here grants nothing.
 */
export async function createCustomerProfile(
  uid: string,
  email: string
): Promise<"created" | "exists"> {
  try {
    await adminDb.collection(COLLECTIONS.USERS).doc(uid).create({
      uid,
      email,
      role: "customer",
      tenantId: null,
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (error) {
    // 6 is ALREADY_EXISTS: another caller made it first.
    if ((error as { code?: number }).code === 6) return "exists";
    throw error;
  }

  await syncUserClaims(uid, "customer", null);
  // Never throws (docs/emails.md), so a mail outage cannot undo a signup.
  await notifyCustomerWelcome(email);
  return "created";
}
