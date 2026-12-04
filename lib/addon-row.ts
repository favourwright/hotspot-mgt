import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { addons } from "@/lib/db-schema";

/**
 * One addon's stored row, or null if it has never been configured. The raw
 * read behind `getAddon` (lib/entitlements.ts, cached), and what billing and
 * the renewal reminder read directly. Its own module because lib/addons.ts
 * and lib/entitlements.ts import each other's neighbours.
 */
export async function readAddon(key: string): Promise<typeof addons.$inferSelect | null> {
  const [row] = await db().select().from(addons).where(eq(addons.key, key));
  return row ?? null;
}
