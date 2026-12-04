import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { users } from "@/lib/db-schema";

/**
 * A user's profile row: what their role and tenant are, independent of the
 * auth provider (the custom claims are derived from it). Null when the
 * account has no profile yet.
 */
export async function readUser(uid: string): Promise<typeof users.$inferSelect | null> {
  const [row] = await db().select().from(users).where(eq(users.uid, uid));
  return row ?? null;
}
