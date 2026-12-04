import { getSessionUser } from "@/lib/session";
import type { UserRole } from "@/lib/auth-claims";

export interface VerifiedUser {
  uid: string;
  email: string;
  role: UserRole;
  tenantId: string | null;
  /**
   * Whether the address has been confirmed. Customer signup does not
   * verify email today (docs/open-items.md), so this is usually false: an
   * email on its own proves nothing about who someone is.
   */
  emailVerified?: boolean;
}

/**
 * The caller, from the session cookie (lib/session.ts), or a 401.
 *
 * The `authHeader` argument is no longer read. It was the Firebase ID token
 * the browser attached to every call; the session cookie now goes with every
 * same-origin request by itself. Kept in the signature so the hundred-odd
 * routes calling these helpers did not all change in the same commit.
 */
export async function verifyAuthToken(
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  authHeader?: string | null
): Promise<VerifiedUser> {
  const user = await getSessionUser();
  if (!user) throw new AuthError("Please sign in again.", 401);
  return {
    uid: user.uid,
    email: user.email,
    role: user.role,
    tenantId: user.tenantId,
    emailVerified: user.emailVerified,
  };
}

/**
 * Verify token and require superadmin role.
 * Throws if user is not superadmin.
 */
export async function verifySuperAdmin(
  authHeader: string | null
): Promise<VerifiedUser> {
  const user = await verifyAuthToken(authHeader);

  if (user.role !== "superadmin") {
    throw new AuthError("Superadmin access required", 403);
  }

  return user;
}

/**
 * Verify token and require owner role.
 * Throws if user is not an owner or superadmin.
 * Optionally verify the owner belongs to a specific tenant.
 */
export async function verifyOwner(
  authHeader: string | null,
  requiredTenantId?: string
): Promise<VerifiedUser> {
  const user = await verifyAuthToken(authHeader);

  if (user.role !== "owner" && user.role !== "superadmin") {
    throw new AuthError("Owner access required", 403);
  }

  if (
    requiredTenantId &&
    user.role === "owner" &&
    user.tenantId !== requiredTenantId
  ) {
    throw new AuthError("Access denied to this tenant", 403);
  }

  return user;
}

/**
 * Verify token and require authenticated user.
 * Any role is accepted. Throws if not authenticated.
 */
export async function verifyAuthenticated(
  authHeader: string | null
): Promise<VerifiedUser> {
  return verifyAuthToken(authHeader);
}

/**
 * Custom error class for auth errors.
 * Carries an HTTP status code.
 */
export class AuthError extends Error {
  constructor(
    message: string,
    public statusCode: number = 401
  ) {
    super(message);
    this.name = "AuthError";
  }
}

/**
 * Verify owner token and return verified user
 * with guaranteed tenantId.
 * Throws if user is not an owner or has no tenant.
 */
export async function verifyOwnerWithTenant(
  authHeader: string | null
): Promise<VerifiedUser & { tenantId: string }> {
  const user = await verifyOwner(authHeader);

  if (!user.tenantId) {
    throw new AuthError("No tenant associated with this account", 403);
  }

  return { ...user, tenantId: user.tenantId };
}

/** Header the browser uses to say which tenant's pages it is on. */
export const TENANT_SLUG_HEADER = "x-tenant-slug";

/**
 * Read-side tenant resolution for /api/admin/* routes.
 *
 * An owner is always scoped to their own tenant - a slug naming someone
 * else's is rejected, so the header can never widen their access. A
 * superadmin has no tenant of their own but is allowed to view any, which
 * requireTenantOwner already permits for the pages themselves; this keeps
 * the API consistent with that.
 *
 * Writes deliberately do not use this: they stay on `requireUnlockedOwner`
 * (lib/billing-lock.ts), which is `verifyOwnerWithTenant` plus the unpaid-fee
 * check - so a superadmin viewing a tenant stays read-only, and an owner
 * whose plan fee has lapsed can read everything but change nothing.
 */
export async function verifyTenantAccessBySlug(
  authHeader: string | null,
  tenantSlug: string | null
): Promise<VerifiedUser & { tenantId: string }> {
  const { getCachedTenantBySlug } = await import("@/lib/tenant-cache");
  const user = await verifyOwner(authHeader);

  if (user.role === "owner") {
    if (!user.tenantId) {
      throw new AuthError("No tenant associated with this account", 403);
    }
    if (tenantSlug) {
      const tenant = await getCachedTenantBySlug(tenantSlug);
      if (!tenant || tenant.id !== user.tenantId) {
        throw new AuthError("Access denied to this tenant", 403);
      }
    }
    return { ...user, tenantId: user.tenantId };
  }

  if (!tenantSlug) {
    throw new AuthError("A tenant must be specified for superadmin access", 400);
  }

  const tenant = await getCachedTenantBySlug(tenantSlug);
  if (!tenant) {
    throw new AuthError("Tenant not found", 404);
  }

  return { ...user, tenantId: tenant.id };
}

/**
 * Helper to handle AuthError in API routes.
 * Returns the appropriate HTTP status and message.
 */
export function handleAuthError(error: unknown): {
  message: string;
  status: number;
} {
  if (error instanceof AuthError) {
    return { message: error.message, status: error.statusCode };
  }

  const message =
    error instanceof Error ? error.message : "Internal server error";
  return { message, status: 500 };
}

/** Who a purchase belongs to: a signed-in customer, or a portal guest. */
export interface Purchaser {
  uid: string;
  email: string;
  /** See `VerifiedUser.emailVerified`. Passed to decision hooks as-is. */
  emailVerified: boolean;
  isGuest: boolean;
}

/**
 * Resolves the buyer for a purchase.
 *
 * **Every purchase needs an account.** There is no anonymous path: no session
 * means no sale, including from the captive portal.
 *
 * That portal used to be the exception, on the reasoning that someone behind
 * a paywall cannot sign up because the confirmation email is on the far side
 * of the internet they are trying to buy. It does not hold for this app.
 * Registration is plain email and password with no verification step and no
 * OAuth popup, and it only talks to this app, which the walled garden every
 * portal install writes already allows (lib/hotspot-portal.ts). A visitor with no data can create an account from
 * the portal page itself, which is what PortalPlans now sends them to do.
 *
 * `isGuest` survives on the type so the existing branches in
 * /api/payment/verify keep compiling and keep their meaning; it is simply
 * always false now. No guest purchase was ever recorded in production, so
 * nothing historical depends on the old shape.
 */
export async function resolvePurchaser(
  authHeader: string | null
): Promise<Purchaser> {
  const user = await verifyAuthToken(authHeader).catch((error) => {
    if (error instanceof AuthError && error.statusCode === 401) {
      throw new AuthError("Please sign in to buy a plan. You can create an account from this page.", 401);
    }
    throw error;
  });
  return {
    uid: user.uid,
    email: user.email,
    emailVerified: user.emailVerified === true,
    isGuest: false,
  };
}
