import { notFound } from "next/navigation";
import { requireSuperAdmin } from "@/lib/server-auth";
import { getPlatformUser } from "@/lib/platform-users";
import { UserDetail } from "@/components/superadmin/user-detail";

export const dynamic = "force-dynamic";

export default async function SuperAdminUserPage({ params }: { params: Promise<{ uid: string }> }) {
  await requireSuperAdmin();

  const { uid } = await params;
  const user = await getPlatformUser(uid);
  if (!user) notFound();

  return <UserDetail user={user} />;
}
