import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "@/lib/db-schema";

/**
 * The Postgres database (Supabase), replacing Firestore. See
 * docs/plans/supabase-migration.md.
 *
 * Reached through Supabase's pooler in **session mode** (port 5432), never
 * transaction mode (6543, `?pgbouncer=true`): session mode keeps transactions
 * and prepared statements behaving normally. Every table lives in the `app`
 * schema, which Supabase's Data API does not expose.
 */
export type Database = PostgresJsDatabase<typeof schema>;
/** A transaction handle, as passed to `db().transaction(async (tx) => ...)`. */
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type DbOrTx = Database | Tx;

// One pool per process. Kept on globalThis so dev reloads do not open new pools.
const globalForDb = globalThis as unknown as { hotspotDb?: Database };

/** TLS for every database except one on this machine. */
export function sslFor(url: string): false | "require" {
  const host = new URL(url).hostname;
  return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host) ? false : "require";
}

function create(): Database {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const client = postgres(url, {
    max: 5,
    ssl: sslFor(url),
    prepare: true,
    onnotice: () => {},
  });
  return drizzle(client, { schema, casing: "snake_case" });
}

/** The database, connected on first use. */
export function db(): Database {
  globalForDb.hotspotDb ??= create();
  return globalForDb.hotspotDb;
}

export { schema };
