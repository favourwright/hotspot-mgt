import { requireSuperAdmin } from "@/lib/server-auth";
import { listOverflowTenants } from "@/lib/overflow-admin";
import { OverflowClient } from "@/components/superadmin/overflow-client";

export const dynamic = "force-dynamic";

export default async function SuperAdminOverflowPage() {
  await requireSuperAdmin();
  return (
    <div className="space-y-6">
      <OverflowClient initial={await listOverflowTenants()} />
    </div>
  );
}
