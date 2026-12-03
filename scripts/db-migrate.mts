/**
 * Applies the SQL migrations in drizzle/ to the named database.
 *
 *   npm run db:migrate -- --target staging
 *   npm run db:migrate -- --target production
 *
 * The target is required (scripts/db-target.mts says why). Its host is
 * printed, never its credentials. Migrations are idempotent: drizzle records
 * what it has applied in `drizzle.__drizzle_migrations` and skips those.
 */
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { describeUrl, targetFromArgs, pointAtTarget } from "./db-target.mjs";

const target = targetFromArgs();
const url = pointAtTarget(target);
const { sslFor } = await import("../lib/db");

console.log(`Migrating ${target}: ${describeUrl(url)}`);
const client = postgres(url, { max: 1, ssl: sslFor(url), onnotice: () => {} });
try {
  await migrate(drizzle(client), { migrationsFolder: "./drizzle" });
  console.log("Migrations applied.");
} finally {
  await client.end();
}
