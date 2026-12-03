export type UserRole = "superadmin" | "owner" | "customer";

export interface UserClaims {
  role: UserRole;
  tenantId: string | null;
}

/** Back-compat: the legacy "admin" role is what "owner" is called now. */
export function normalizeRole(raw: unknown): UserRole | null {
  if (raw === "admin") return "owner";
  if (raw === "superadmin" || raw === "owner" || raw === "customer") return raw;
  return null;
}
