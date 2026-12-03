/**
 * Applies the SQL migrations in drizzle/ to DATABASE_URL.
 *
 *   npm run db:migrate
 *
 * Env comes from scripts/load-env.mts, so `.env.production` wins over
 * `.env.development.local`. The target host and database are printed (never
 * the credentials) so a run against the wrong project is visible before it
 * matters. Migrations are idempotent: drizzle records what it has applied in
 * `drizzle.__drizzle_migrations` and skips those.
 */
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { loadScriptEnv } from "./load-env.mjs";

loadScriptEnv();
const { sslFor } = await import("../lib/db");

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}
const target = new URL(url);
if (target.port === "6543" || target.searchParams.has("pgbouncer")) {
  console.error("DATABASE_URL is Supabase's transaction pooler. Use the session pooler (port 5432).");
  process.exit(1);
}
console.log(`Migrating ${target.hostname}:${target.port || 5432}${target.pathname}`);

const client = postgres(url, { max: 1, ssl: sslFor(url), onnotice: () => {} });
try {
  await migrate(drizzle(client), { migrationsFolder: "./drizzle" });
  console.log("Migrations applied.");
} finally {
  await client.end();
}
