/**
 * Read-only checks against a database. Writes nothing, prints no passwords
 * and no secret values. Exit 1 means something needs a look.
 *
 *  1. Who holds superadmin? Only the SUPERADMIN_EMAIL account should
 *     (docs/auth-and-security.md, "Who is the superadmin"). Any other got it
 *     some other way: revoke it and read the logs.
 *  2. Would any stored router be refused by lib/router-address.ts? A refused
 *     router is a venue that stops selling, so fix the data or the allowlist
 *     first. Never deploy past a finding here.
 *
 * Run: npm run audit:security -- --target production
 *
 * The target is required (scripts/db-target.mts says why).
 */
import { loadScriptEnv } from "./load-env.mjs";
import { describeUrl, pointAtTarget, targetFromArgs } from "./db-target.mjs";

loadScriptEnv();
const url = pointAtTarget(targetFromArgs());

const { eq } = await import("drizzle-orm");
const { db } = await import("../lib/db");
const { authUser, routers: routersTable, users } = await import("../lib/db-schema");
const { routerAddressKind } = await import("../lib/router-address");

console.log(`Reading ${describeUrl(url)}`);
const designated = (process.env.SUPERADMIN_EMAIL || process.env.ADMIN_EMAIL || "")
  .trim()
  .toLowerCase();

let findings = 0;

function mask(email: string | undefined): string {
  if (!email) return "(no email)";
  const [local, domain] = email.split("@");
  return `${local.slice(0, 2)}***@${domain}`;
}

// 1. The role the app trusts, from the profile row, beside the login's address.
console.log("Superadmins");
const supers = await db()
  .select({ uid: users.uid, email: authUser.email, profileEmail: users.email, verified: authUser.emailVerified, created: users.createdAt })
  .from(users)
  .leftJoin(authUser, eq(authUser.id, users.uid))
  .where(eq(users.role, "superadmin"));
for (const row of supers) {
  // The login's address when there is one: that is what signs in.
  const email = row.email ?? row.profileEmail;
  const expected = email.toLowerCase() === designated;
  if (!expected) findings += 1;
  console.log(
    `  ${expected ? "ok      " : "UNEXPECTED"} ${row.uid} ${mask(email)} ` +
      `verified=${row.verified ?? "no login"} created=${row.created.toISOString()}`
  );
}

// 2. Routers, by the same function the guard runs.
console.log("\nStored router addresses");
let plaintextPasswords = 0;
const routers = await db().select().from(routersTable);
for (const data of routers) {
  if (data.routerPass) plaintextPasswords += 1;
  for (const field of ["routerIp", "wireguardTunnelIp"] as const) {
    const value = data[field];
    if (value === undefined || value === null || value === "") continue;
    if (!routerAddressKind(value)) {
      findings += 1;
      console.log(`  REFUSED  tenants/${data.tenantId}/routers/${data.id} ${field}=${String(value)} method=${data.connectionMethod}`);
    }
  }
}
console.log(`  ${routers.length} routers checked`);
// A count, not a finding: plaintext is expected until npm run routers:encrypt.
console.log(`  ${plaintextPasswords} still hold a plaintext password`);

console.log(findings === 0 ? "\nNothing to act on." : `\n${findings} finding(s) above need a look.`);
process.exit(findings === 0 ? 0 : 1);
