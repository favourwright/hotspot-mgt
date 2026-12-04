import { requireSuperAdmin } from "@/lib/server-auth";
import { listOverflowTenants } from "@/lib/overflow-admin";
import { OverflowClient } from "@/components/superadmin/overflow-client";

export const dynamic = "force-dynamic";

/** `?month=YYYY-MM`, one of the last twelve, picks the tally shown; the rest is live. */
export default async function SuperAdminOverflowPage({
  searchParams,
}: {
  searchParams: Promise<{ month?: string }>;
}) {
  await requireSuperAdmin();
  const { month } = await searchParams;
  return <OverflowClient data={await listOverflowTenants(month)} />;
}
