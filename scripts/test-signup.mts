/**
 * Accounts and logins against a real database (PGlite, scripts/test-db.mts):
 *
 * - signup makes the login and the profile in one request, and never leaves
 *   one without the other (what stopped buyers at gex on 2026-11-29);
 * - sign-in, including an account imported from Firebase, whose old hash is
 *   checked once and replaced;
 * - the superadmin rule: granted only to a confirmed SUPERADMIN_EMAIL;
 * - the emailed links: confirm, change, reset, each single-use.
 *
 *   npm run test:signup
 */
import { startTestDb } from "./test-db.mjs";

delete process.env.MAILTRAP_API_TOKEN;
delete process.env.MAILTRAP_SENDER_EMAIL;
delete process.env.SUPERADMIN_EMAIL;
delete process.env.ADMIN_EMAIL;
process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
// Firebase's published example parameters (scripts/test-firebase-scrypt.mts).
process.env.FIREBASE_HASH_SIGNER_KEY =
  "jxspr8Ki0RYycVU8zykbdLGjFQ3McFUH0uiiTvC8pVMXAn210wjLNmdZJzxUECKbm0QsEmYUSDzZvpjeJ9WmXA==";
process.env.FIREBASE_HASH_SALT_SEPARATOR = "Bw==";
process.env.FIREBASE_HASH_ROUNDS = "8";
process.env.FIREBASE_HASH_MEM_COST = "14";
await startTestDb();

const { NextRequest } = await import("next/server");
const { and, eq, sql } = await import("drizzle-orm");
const { db } = await import("../lib/db");
const { authAccount, authSession, authUser, tenants, users } = await import("../lib/db-schema");
const { POST: signup } = await import("../app/api/auth/signup/route");
const { POST: signIn } = await import("../app/api/auth/sign-in/route");
const { POST: action } = await import("../app/api/auth/action/route");
const identity = await import("../lib/email-identity");
const { storedFirebaseHash } = await import("../lib/firebase-scrypt");

let failed = 0;
let total = 0;
function check(name: string, ok: boolean, detail = "") {
  total += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`);
}

let ipCounter = 1;
async function call(handler: (r: InstanceType<typeof NextRequest>) => Promise<Response>, path: string, body: unknown) {
  const response = await handler(
    new NextRequest(`http://localhost:3000${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": `203.0.113.${ipCounter++}` },
      body: JSON.stringify(body),
    })
  );
  return { status: response.status, body: await response.json() };
}
const callSignup = (body: unknown) => call(signup, "/api/auth/signup", body);
const callSignIn = (body: unknown) => call(signIn, "/api/auth/sign-in", body);
const callAction = (body: unknown) => call(action, "/api/auth/action", body);

const loginOf = async (email: string) =>
  (await db().select().from(authUser).where(eq(authUser.email, email)))[0];
const profileOf = async (uid: string) => (await db().select().from(users).where(eq(users.uid, uid)))[0];
const hashOf = async (uid: string) =>
  (await db().select({ p: authAccount.password }).from(authAccount).where(eq(authAccount.userId, uid)))[0]?.p ?? "";
const sessionsOf = async (uid: string) =>
  (await db().select().from(authSession).where(eq(authSession.userId, uid))).length;
const codeOf = (link: string) => new URL(link).searchParams.get("oobCode")!;

/* ------------------------------------------------------------- signup */
{
  const first = await callSignup({ email: "  Buyer@Example.com ", password: "secret1" });
  check("a new address is created", first.status === 200 && first.body.data?.role === "customer", JSON.stringify(first.body));
  const login = await loginOf("buyer@example.com");
  check("the login is stored lowercased", Boolean(login));
  check("with its profile, as a customer", (await profileOf(login.id))?.role === "customer");
  check("and a session", (await sessionsOf(login.id)) === 1);

  const again = await callSignup({ email: "buyer@example.com", password: "secret1" });
  check("a second try is told the address exists", again.status === 409 && again.body.code === "EMAIL_EXISTS", JSON.stringify(again.body));

  const short = await callSignup({ email: "short@example.com", password: "12345" });
  check("a short password is refused", short.status === 400 && short.body.code === "WEAK_PASSWORD");
  const bad = await callSignup({ email: "not-an-address", password: "secret1" });
  check("a bad address is refused", bad.status === 400 && bad.body.code === "INVALID_EMAIL");
  check("neither made a login", !(await loginOf("short@example.com")));

  // A profile that cannot be written takes the login back out with it.
  await db().execute(sql`ALTER TABLE app.users RENAME TO users_away`);
  const broken = await callSignup({ email: "broken@example.com", password: "secret1" });
  await db().execute(sql`ALTER TABLE app.users_away RENAME TO users`);
  check("a failed profile fails the signup", broken.status === 500, JSON.stringify(broken.body));
  check("and leaves no login behind", !(await loginOf("broken@example.com")));
  const retry = await callSignup({ email: "broken@example.com", password: "secret1" });
  check("so a retry starts clean", retry.status === 200, JSON.stringify(retry.body));
}

/* ------------------------------------------------------------ sign-in */
{
  const ok = await callSignIn({ email: "BUYER@example.com", password: "secret1" });
  check("the right password signs in", ok.status === 200 && ok.body.data?.role === "customer", JSON.stringify(ok.body));
  const wrong = await callSignIn({ email: "buyer@example.com", password: "secret2" });
  check("a wrong password is refused with 401", wrong.status === 401, JSON.stringify(wrong.body));
  const nobody = await callSignIn({ email: "nobody@example.com", password: "secret1" });
  check("an unknown address gets the same answer", nobody.status === 401 && nobody.body.error === wrong.body.error);
}

/* --------------------------------------------- an account from Firebase */
{
  // As scripts/auth-import.mts writes one: Firebase's uid, hash and salt.
  const uid = "fbUid0000000000000000000001";
  await db().insert(authUser).values({ id: uid, email: "old@example.com", emailVerified: true });
  await db().insert(authAccount).values({
    id: "acc-old",
    accountId: uid,
    providerId: "credential",
    userId: uid,
    password: storedFirebaseHash(
      "lSrfV15cpx95/sZS2W9c9Kp6i/LVgQNDNC/qzrCnh1SAyZvqmZqAjTdn3aoItz+VHjoZilo78198JAdRuid5lQ==",
      "42xEC+ixf3L2lw=="
    ),
  });
  await db().insert(users).values({ uid, email: "old@example.com", role: "customer", tenantId: null });

  const wrong = await callSignIn({ email: "old@example.com", password: "not-it" });
  check("an imported account refuses a wrong password", wrong.status === 401);
  check("and keeps its Firebase hash", (await hashOf(uid)).startsWith("firebase$"));

  const ok = await callSignIn({ email: "old@example.com", password: "user1password" });
  check("its Firebase password signs in", ok.status === 200, JSON.stringify(ok.body));
  const after = await hashOf(uid);
  check("and the hash is replaced with Better Auth's", Boolean(after) && !after.startsWith("firebase$"));
  const again = await callSignIn({ email: "old@example.com", password: "user1password" });
  check("which signs in from then on", again.status === 200);
  check("checkPassword agrees", await identity.checkPassword(uid, "user1password"));
  check("and refuses another", !(await identity.checkPassword(uid, "user1passwore")));
}

/* --------------------------------------------------------- superadmin */
{
  process.env.SUPERADMIN_EMAIL = "Boss@Example.com";
  await callSignup({ email: "boss@example.com", password: "secret1" });
  const boss = await loginOf("boss@example.com");

  const unconfirmed = await callSignIn({ email: "boss@example.com", password: "secret1" });
  check("the address, unconfirmed, is not made superadmin", unconfirmed.body.data?.role === "customer");

  await db().update(authUser).set({ emailVerified: true }).where(eq(authUser.id, boss.id));
  const confirmed = await callSignIn({ email: "boss@example.com", password: "secret1" });
  check("confirmed, it is", confirmed.body.data?.role === "superadmin", JSON.stringify(confirmed.body));
  check("on the profile", (await profileOf(boss.id))?.role === "superadmin");

  // A drifted env value must never demote the account that holds the role.
  process.env.SUPERADMIN_EMAIL = "someone-else@example.com";
  const drifted = await callSignIn({ email: "boss@example.com", password: "secret1" });
  check("a different SUPERADMIN_EMAIL does not demote it", drifted.body.data?.role === "superadmin");
  delete process.env.SUPERADMIN_EMAIL;
}

/* ------------------------------------------------------ the email links */
{
  const login = await loginOf("buyer@example.com");

  const verify = codeOf(await identity.verificationLink(login.id, login.email));
  const done = await callAction({ mode: "verifyEmail", code: verify });
  check("a verification link confirms the address", done.status === 200 && (await loginOf("buyer@example.com")).emailVerified);
  const twice = await callAction({ mode: "verifyEmail", code: verify });
  check("and works once", twice.status === 410);

  const bogus = await callAction({ mode: "verifyEmail", code: "an-old-firebase-oobcode" });
  check("an unknown code (a Firebase link from before) is expired, not an error", bogus.status === 410);

  // Change: confirmed at the new address, copies follow.
  await db().insert(tenants).values({
    id: "t1",
    slug: "t1",
    businessName: "T One",
    ownerUid: login.id,
    ownerEmail: "buyer@example.com",
    planId: "",
    planName: "Free",
    status: "active",
    platformFeePercent: 0,
    monthlyFee: 0,
  });
  await db().update(users).set({ role: "owner", tenantId: "t1" }).where(eq(users.uid, login.id));

  let inUse = false;
  try {
    await identity.changeEmailLink(login.id, "buyer@example.com", "boss@example.com");
  } catch (error) {
    inUse = error instanceof identity.EmailInUse;
  }
  check("changing to an address in use is refused", inUse);

  const change = codeOf(await identity.changeEmailLink(login.id, "buyer@example.com", "buyer2@example.com"));
  check("nothing changes until the link is used", Boolean(await loginOf("buyer@example.com")));
  const changed = await callAction({ mode: "verifyAndChangeEmail", code: change });
  check("the link changes the address", changed.status === 200 && Boolean(await loginOf("buyer2@example.com")), JSON.stringify(changed.body));
  check("the profile follows", (await profileOf(login.id))?.email === "buyer2@example.com");
  const [tenant] = await db().select().from(tenants).where(eq(tenants.id, "t1"));
  check("and the tenant's owner email", tenant.ownerEmail === "buyer2@example.com");
  check("the old address signs in no more", (await callSignIn({ email: "buyer@example.com", password: "secret1" })).status === 401);

  // Reset: the new password, and every session ended.
  check("a reset for an unknown address makes no link", (await identity.passwordResetLink("nobody@example.com")) === null);
  const before = await sessionsOf(login.id);
  const reset = codeOf((await identity.passwordResetLink("BUYER2@example.com"))!);
  const peek = await callAction({ mode: "resetPassword", code: reset, check: true });
  check("a reset link says whose it is, without being spent", peek.body.data?.email === "buyer2@example.com");
  const tooShort = await callAction({ mode: "resetPassword", code: reset, newPassword: "12345" });
  check("a short new password is refused", tooShort.status === 400);
  const set = await callAction({ mode: "resetPassword", code: reset, newPassword: "newpass1" });
  check("the reset sets the password", set.status === 200, JSON.stringify(set.body));
  check("and ends every session", before > 0 && (await sessionsOf(login.id)) === 0, `${before}`);
  check("the new password signs in", (await callSignIn({ email: "buyer2@example.com", password: "newpass1" })).status === 200);
  check("the old one does not", (await callSignIn({ email: "buyer2@example.com", password: "secret1" })).status === 401);
  const reused = await callAction({ mode: "resetPassword", code: reset, newPassword: "another1" });
  check("a reset link works once", reused.status === 410);

  const owner = await profileOf(login.id);
  check("the owner keeps their role and tenant through all of it", owner?.role === "owner" && owner.tenantId === "t1");
  const accounts = await db()
    .select()
    .from(authAccount)
    .where(and(eq(authAccount.userId, login.id), eq(authAccount.providerId, "credential")));
  check("and still has exactly one password", accounts.length === 1);
}

console.log(`${total - failed}/${total} passed`);
process.exit(failed ? 1 : 0);
