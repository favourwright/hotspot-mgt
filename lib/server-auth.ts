import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/session";
import type { UserRole } from "@/lib/auth-claims";

export interface ServerUser {
  uid: string;
  email: string;
  role: UserRole;
  tenantId: string | null;
}

/**
 * Resolves the caller's identity server-side from the session cookie - the
 * only thing a server component can trust. Client-side Zustand state
 * (userRole, etc.) is not available here and must never be used to gate
 * data fetching, only the UI.
 *
 * A database that cannot be reached throws rather than returning null: that
 * is not the same as being signed out (lib/session.ts).
 */
export async function getServerUser(): Promise<ServerUser | null> {
  const user = await getSessionUser();
  if (!user) return null;
  return { uid: user.uid, email: user.email, role: user.role, tenantId: user.tenantId };
}

/** Server-component guard for /superadmin/* pages - redirects before any data is fetched. */
export async function requireSuperAdmin(): Promise<ServerUser> {
  const serverUser = await getServerUser();
  if (!serverUser) {
    redirect("/auth?redirect=/superadmin");
  }
  if (serverUser.role !== "superadmin") {
    redirect("/");
  }
  return serverUser;
}
