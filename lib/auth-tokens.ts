import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, lte } from "drizzle-orm";
import { db } from "@/lib/db";
import { authVerification } from "@/lib/db-schema";
import { newId } from "@/lib/db-rows";

/**
 * Single-use tokens for the links we email: confirm an address, change it,
 * reset a password. They replace Firebase's `oobCode`.
 *
 * Kept in Better Auth's verification table, but only ever by this module.
 * Stored as a hash of the token, so a copy of the table cannot be turned
 * into working links; the token itself only exists in the email.
 *
 * Spent atomically: one DELETE ... RETURNING, so two clicks on the same link
 * cannot both succeed.
 */

export type TokenPurpose = "verify-email" | "change-email" | "reset-password";

/** How long each kind of link works. Reset matches the copy in its email: an hour. */
export const TOKEN_TTL_MS: Record<TokenPurpose, number> = {
  "verify-email": 3 * 24 * 60 * 60 * 1000,
  "change-email": 24 * 60 * 60 * 1000,
  "reset-password": 60 * 60 * 1000,
};

function identifier(purpose: TokenPurpose, token: string): string {
  return `${purpose}:${createHash("sha256").update(token).digest("base64url")}`;
}

/** Makes a token carrying `value`, and returns it. */
export async function createToken(purpose: TokenPurpose, value: Record<string, string>): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const now = Date.now();
  await db()
    .insert(authVerification)
    .values({
      id: newId(),
      identifier: identifier(purpose, token),
      value: JSON.stringify(value),
      expiresAt: new Date(now + TOKEN_TTL_MS[purpose]),
    });
  // Expired tokens of any kind go with each new one, so the table stays small
  // without a job of its own.
  await db().delete(authVerification).where(lte(authVerification.expiresAt, new Date(now)));
  return token;
}

/** What a live token carries, without spending it. Null when unknown or expired. */
export async function peekToken(purpose: TokenPurpose, token: string): Promise<Record<string, string> | null> {
  const [row] = await db()
    .select({ value: authVerification.value })
    .from(authVerification)
    .where(and(eq(authVerification.identifier, identifier(purpose, token)), gt(authVerification.expiresAt, new Date())));
  return row ? (JSON.parse(row.value) as Record<string, string>) : null;
}

/** Spends a token: what it carried, or null when unknown, expired or already used. */
export async function consumeToken(purpose: TokenPurpose, token: string): Promise<Record<string, string> | null> {
  const [row] = await db()
    .delete(authVerification)
    .where(and(eq(authVerification.identifier, identifier(purpose, token)), gt(authVerification.expiresAt, new Date())))
    .returning({ value: authVerification.value });
  return row ? (JSON.parse(row.value) as Record<string, string>) : null;
}
