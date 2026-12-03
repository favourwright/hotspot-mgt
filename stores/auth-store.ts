import { create } from "zustand";
import type { AccountSummary, SessionUser, TenantSummary } from "@/lib/account-client";

/**
 * Who is signed in, for the UI only. Filled from /api/auth/me
 * (lib/session-client.ts). The server never trusts any of it: every page and
 * API route checks the session cookie itself.
 */
interface AuthState {
  user: SessionUser | null;
  userRole: "superadmin" | "owner" | "customer" | null;
  loading: boolean;
  tenant: TenantSummary | null;
  tenantId: string | null;
  setAccount: (account: AccountSummary | null) => void;
  setLoading: (loading: boolean) => void;
  reset: () => void;
  setTenant: (tenant: TenantSummary | null) => void;
  setTenantId: (tenantId: string | null) => void;
}

export const useAuthStore = create<AuthState>((set) => ({
  user: null,
  userRole: null,
  loading: true,
  tenant: null,
  tenantId: null,
  setAccount: (account) =>
    set({
      user: account?.user ?? null,
      userRole: account?.role ?? null,
      tenantId: account?.role === "owner" ? account.tenantId : null,
      tenant: account?.role === "owner" ? account.tenant : null,
    }),
  setLoading: (loading) => set({ loading }),
  reset: () =>
    set({
      user: null,
      userRole: null,
      loading: false,
      tenant: null,
      tenantId: null,
    }),
  setTenant: (tenant) => set({ tenant }),
  setTenantId: (tenantId) => set({ tenantId }),
}));
