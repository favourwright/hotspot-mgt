import type { UserRole } from "@/lib/auth-claims";

/**
 * What the browser may know about the signed-in account, from /api/auth/me.
 * The whole of what any client code reads off a tenant.
 */
export interface TenantSummary {
  id: string;
  slug: string;
  businessName: string;
  monthlyFee: number | null;
}

/** The signed-in login, as the browser sees it. */
export interface SessionUser {
  uid: string;
  email: string;
  emailVerified: boolean;
}

export interface AccountSummary {
  user: SessionUser;
  role: UserRole;
  tenantId: string | null;
  tenant: TenantSummary | null;
}

/**
 * Asks the server who is signed in. `null` means nobody is. Throws on
 * anything else, so that callers cannot read an outage as "signed out".
 */
export async function fetchAccountSummary(): Promise<AccountSummary | null> {
  const response = await fetch("/api/auth/me", { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Account lookup failed with HTTP ${response.status}`);
  }
  const body = await response.json();
  return body.data ?? null;
}
