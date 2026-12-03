import { fetchAccountSummary, type AccountSummary } from "@/lib/account-client";
import { useAuthStore } from "@/stores/auth-store";

/**
 * The browser's half of signing in and out. The session itself is an
 * httpOnly cookie set by the server (lib/auth.ts); it goes with every
 * same-origin request, on the apex and every tenant subdomain, so nothing
 * here holds a credential. What the browser keeps is only who is signed in,
 * in the auth store, for the UI.
 */

export interface SignInResult {
  role: AccountSummary["role"];
  tenantId: string | null;
  tenantSlug: string | null;
}

export class SignInError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

/** POST /api/auth/sign-in, then the store. Throws SignInError with a sentence for the form. */
export async function signIn(email: string, password: string): Promise<SignInResult> {
  const response = await fetch("/api/auth/sign-in", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.success) {
    throw new SignInError(body?.error ?? "Failed to sign in. Please try again.", response.status);
  }
  await refreshSession();
  return body.data as SignInResult;
}

/** Ends the session on the server, then forgets it here. */
export async function signOut(): Promise<void> {
  try {
    await fetch("/api/auth/session", { method: "DELETE" });
  } catch (error) {
    console.error("Failed to end the server session:", error);
  }
  useAuthStore.getState().reset();
}

/**
 * Re-reads who is signed in into the auth store. Call it after anything that
 * changes the account: a sign-in, onboarding making an owner, a confirmed
 * email. Role and tenant are read fresh by the server on every request, so
 * this only brings the UI up to date.
 *
 * A failed lookup leaves the store as it was: an outage is not a sign-out.
 */
export async function refreshSession(): Promise<AccountSummary | null | undefined> {
  const store = useAuthStore.getState();
  try {
    const summary = await fetchAccountSummary();
    store.setAccount(summary);
    return summary;
  } catch (error) {
    console.error("Could not check the session:", error);
    return undefined;
  } finally {
    store.setLoading(false);
  }
}
