import { readFileSync } from "node:fs";
import dotenv from "dotenv";

/**
 * Which Postgres a script works on, named on the command line every time.
 *
 * scripts/load-env.mts lets `.env.production` win, which is right for the
 * Firebase scripts and wrong here: once production's DATABASE_URL exists, a
 * migration or a copy rehearsal would land on production by default. So the
 * `db:` scripts take `--target staging` or `--target production` and read
 * DATABASE_URL from that one file only. There is no default.
 */
export type DbTarget = "staging" | "production";

const FILES: Record<DbTarget, string> = {
  staging: ".env.development.local",
  production: ".env.production",
};

export function targetFromArgs(argv: string[] = process.argv): DbTarget {
  const i = argv.indexOf("--target");
  const value = i >= 0 ? argv[i + 1] : undefined;
  if (value !== "staging" && value !== "production") {
    console.error("Say which database: --target staging, or --target production.");
    process.exit(1);
  }
  return value;
}

/** DATABASE_URL from the target's env file, refusing the transaction pooler. */
export function databaseUrlFor(target: DbTarget): string {
  let url: string | undefined;
  try {
    url = dotenv.parse(readFileSync(FILES[target])).DATABASE_URL;
  } catch {
    // Reported below.
  }
  if (!url) {
    console.error(`DATABASE_URL is not set in ${FILES[target]}.`);
    process.exit(1);
  }
  const parsed = new URL(url);
  if (parsed.port === "6543" || parsed.searchParams.has("pgbouncer")) {
    console.error(`${FILES[target]} has Supabase's transaction pooler. Use the session pooler (port 5432).`);
    process.exit(1);
  }
  return url;
}

/** Host, port and database, never the credentials. */
export function describeUrl(url: string): string {
  const u = new URL(url);
  return `${u.hostname}:${u.port || 5432}${u.pathname}`;
}

/**
 * Points this process at the target: sets DATABASE_URL before lib/db is
 * imported, overriding whatever loadScriptEnv put there.
 */
export function pointAtTarget(target: DbTarget): string {
  const url = databaseUrlFor(target);
  process.env.DATABASE_URL = url;
  return url;
}
