/**
 * Loads Firebase Auth's users into the login tables (lib/db-schema.ts,
 * "Better Auth"), keeping each account's uid and password hash, so nobody
 * resets a password or loses their profile at the move. Each hash is checked
 * once, at that account's next sign-in, then replaced (lib/firebase-scrypt.ts).
 *
 * The input is Firebase's own export, which reads Auth, not Firestore:
 *
 *   firebase auth:export firebase-users.json --format=json --project <id>
 *
 * It holds every password hash: keep it outside the repo and delete it once
 * imported. Then:
 *
 *   npm run auth:import -- --target staging firebase-users.json --dry-run
 *   npm run auth:import -- --target staging firebase-users.json
 *
 * Re-runnable: an account already there is left alone, so a hash already
 * upgraded by a sign-in is never put back. Sign-in needs the project's hash
 * parameters (FIREBASE_HASH_*, from the console: Authentication, Users,
 * Password hash parameters) in that environment.
 *
 * The target is required (scripts/db-target.mts says why).
 */
import { readFileSync } from "node:fs";
import { loadScriptEnv } from "./load-env.mjs";
import { describeUrl, pointAtTarget, targetFromArgs } from "./db-target.mjs";

loadScriptEnv();
const url = pointAtTarget(targetFromArgs());

const { inArray } = await import("drizzle-orm");
const { db } = await import("../lib/db");
const { authAccount, authUser, users } = await import("../lib/db-schema");
const { newId } = await import("../lib/db-rows");
const { storedFirebaseHash } = await import("../lib/firebase-scrypt");

const args = process.argv.slice(2).filter((a) => !a.startsWith("--") && !["staging", "production"].includes(a));
const dryRun = process.argv.includes("--dry-run");
const file = args[0];
if (!file) {
  console.error("Usage: npm run auth:import -- --target <staging|production> <export.json> [--dry-run]");
  process.exit(1);
}

interface FirebaseUser {
  localId: string;
  email?: string;
  emailVerified?: boolean;
  passwordHash?: string;
  salt?: string;
  createdAt?: string;
  disabled?: boolean;
}

const exported = JSON.parse(readFileSync(file, "utf8")) as { users?: FirebaseUser[] };
const all = exported.users ?? [];
console.log(`Importing into ${describeUrl(url)}${dryRun ? " (dry run, nothing written)" : ""}`);
console.log(`${all.length} accounts in the export`);

const problems: string[] = [];
const seenEmails = new Map<string, string>();
const rows: Array<{ user: typeof authUser.$inferInsert; account: typeof authAccount.$inferInsert | null }> = [];

for (const u of all) {
  const email = u.email?.trim().toLowerCase();
  if (!email) {
    problems.push(`${u.localId}: no email, skipped`);
    continue;
  }
  const other = seenEmails.get(email);
  if (other) {
    problems.push(`${u.localId}: ${email} is also ${other}, skipped`);
    continue;
  }
  seenEmails.set(email, u.localId);
  if (u.disabled) problems.push(`${u.localId}: disabled in Firebase, imported anyway (nothing here disables a login)`);
  const created = u.createdAt ? new Date(Number(u.createdAt)) : new Date();
  rows.push({
    user: { id: u.localId, email, emailVerified: u.emailVerified === true, createdAt: created, updatedAt: created },
    account:
      u.passwordHash && u.salt
        ? {
            id: newId(),
            accountId: u.localId,
            providerId: "credential",
            userId: u.localId,
            password: storedFirebaseHash(u.passwordHash, u.salt),
            createdAt: created,
            updatedAt: created,
          }
        : null,
  });
  if (!u.passwordHash || !u.salt) problems.push(`${u.localId}: no password hash; can sign in only after a reset`);
}

const ids = rows.map((r) => r.user.id);
const existing = new Set(
  ids.length
    ? (await db().select({ id: authUser.id }).from(authUser).where(inArray(authUser.id, ids))).map((r) => r.id)
    : []
);
const withProfile = new Set(
  ids.length ? (await db().select({ uid: users.uid }).from(users).where(inArray(users.uid, ids))).map((r) => r.uid) : []
);
const fresh = rows.filter((r) => !existing.has(r.user.id));

console.log(`${existing.size} already here, left alone`);
console.log(`${fresh.length} to import, ${fresh.filter((r) => r.account).length} with a password`);
console.log(`${rows.filter((r) => !withProfile.has(r.user.id)).length} have no profile row yet (made at first sign-in)`);
for (const p of problems) console.log(`  note: ${p}`);

if (!dryRun && fresh.length) {
  await db().transaction(async (tx) => {
    for (const r of fresh) {
      await tx.insert(authUser).values(r.user).onConflictDoNothing();
      if (r.account) await tx.insert(authAccount).values(r.account).onConflictDoNothing();
    }
  });
  console.log(`Imported ${fresh.length}.`);
}
process.exit(0);
