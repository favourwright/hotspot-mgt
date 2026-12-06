import { cookies } from "next/headers";

import { ADMIN_LOCATION_COOKIE } from "@/lib/location-cookie";

/**
 * Which location an admin page opens on: the one last chosen on any admin
 * page (lib/location-cookie.ts), while it is still in the list, otherwise
 * the first in the list. Read on the server so the page paints on the
 * right location without a flash of the default.
 */
export async function initialAdminLocationId(
  locations: ReadonlyArray<{ id: string }>
): Promise<string | null> {
  const remembered = (await cookies()).get(ADMIN_LOCATION_COOKIE)?.value;
  if (remembered && locations.some((l) => l.id === remembered)) return remembered;
  return locations[0]?.id ?? null;
}
