"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuthStore } from "@/stores/auth-store";
import { refreshSession, signOut } from "@/lib/session-client";

/**
 * Learns who is signed in once per page load, from the session cookie via
 * /api/auth/me. One cookie covers the apex and every tenant subdomain, so
 * there is nothing per-origin to restore or reconcile: what Firebase's
 * per-origin state used to need (docs/auth-and-security.md) is gone with it.
 */
export function AuthProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    void refreshSession();
  }, []);

  return <>{children}</>;
}

export function useAuth() {
  const { user, userRole, loading } = useAuthStore();
  const router = useRouter();

  const logout = async () => {
    await signOut();
    router.push("/auth");
  };

  return { user, userRole, loading, logout };
}
