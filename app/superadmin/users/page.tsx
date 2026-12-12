import { requireSuperAdmin } from "@/lib/server-auth";
import { countUsers, getJoinedViaOptions, getUsersOverview, queryUsers, USERS_PAGE_SIZE } from "@/lib/platform-users";
import { UsersClient } from "@/components/superadmin/users-client";

export const dynamic = "force-dynamic";

export default async function SuperAdminUsersPage() {
  await requireSuperAdmin();

  // Page one unfiltered, like Transactions: filters in the URL are applied by
  // the client, so typing never re-runs this component.
  const filters = { role: null, segment: null, search: null };
  const [overview, page, count, businesses] = await Promise.all([
    getUsersOverview(),
    queryUsers({ filters }),
    countUsers(filters),
    getJoinedViaOptions(),
  ]);

  return (
    <UsersClient
      overview={overview}
      initialUsers={page.users}
      initialCursor={page.nextCursor}
      initialCount={count}
      pageSize={USERS_PAGE_SIZE}
      businesses={businesses}
    />
  );
}
