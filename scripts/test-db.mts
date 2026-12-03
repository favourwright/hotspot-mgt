/**
 * A throwaway Postgres for tests, inside the test process: PGlite (Postgres
 * compiled to WASM), so no Docker and no network. The real migrations in
 * drizzle/ are applied, then `db()` from lib/db.ts returns this database for
 * the rest of the process.
 *
 *   import { startTestDb, resetTestDb } from "./test-db.mjs";
 *   await startTestDb();   // before importing anything that queries
 *
 * One connection, so it cannot show two transactions racing. Tests that need
 * that (test:capacity-race-sql, test:seat-race) run against staging instead,
 * under throwaway ids. It does show the opposite mistake: a query on `db()`
 * inside a transaction hangs here, where a real pool would hide it until full.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { sql } from "drizzle-orm";
import * as schema from "../lib/db-schema";

let client: PGlite | null = null;

export async function startTestDb(): Promise<void> {
  client = new PGlite();
  // Supabase's Data API roles, which drizzle/0001_lock_down.sql revokes from.
  await client.exec("CREATE ROLE anon; CREATE ROLE authenticated;");
  const testDb = drizzle(client, { schema, casing: "snake_case" });
  await migrate(testDb, { migrationsFolder: "./drizzle" });
  // lib/db.ts keeps its one database on globalThis; this takes that place.
  (globalThis as unknown as { hotspotDb?: unknown }).hotspotDb = testDb;
}

/** Empties every table in `app`, for a test that wants a clean start. */
export async function resetTestDb(): Promise<void> {
  if (!client) throw new Error("startTestDb() first");
  const testDb = drizzle(client, { schema, casing: "snake_case" });
  const { rows } = await client.query<{ tablename: string }>(
    "select tablename from pg_tables where schemaname = 'app'",
  );
  await testDb.execute(sql.raw(`TRUNCATE ${rows.map((r) => `app.${r.tablename}`).join(", ")}`));
}
