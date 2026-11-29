/**
 * Accounts are never left without a profile, against real Auth and Firestore
 * emulators: signup makes the login, the profile and the claims in one request
 * (app/api/auth/signup/route.ts), a second try for the same address is told it
 * exists, and a login that somehow has no profile is given one the first time
 * it is used (verifyAuthToken) instead of being refused, which is what stopped
 * buyers at gex on 2026-11-29. Refuses to run anywhere but the emulators.
 *
 *   npm run test:signup
 */
import { generateKeyPairSync } from "node:crypto";

const AUTH = process.env.FIREBASE_AUTH_EMULATOR_HOST;
const STORE = process.env.FIRESTORE_EMULATOR_HOST;
if (!AUTH || !STORE) {
  console.error("Refusing to run: the Auth and Firestore emulators are not set. Use `npm run test:signup`.");
  process.exit(1);
}

const PROJECT = "demo-signup";
process.env.FIREBASE_ADMIN_PROJECT_ID = PROJECT;
process.env.FIREBASE_ADMIN_CLIENT_EMAIL = `test@${PROJECT}.iam.gserviceaccount.com`;
process.env.FIREBASE_ADMIN_PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

await fetch(`http://${STORE}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: "DELETE" });
await fetch(`http://${AUTH}/emulator/v1/projects/${PROJECT}/accounts`, { method: "DELETE" });

const { NextRequest } = await import("next/server");
const { adminAuth, adminDb } = await import("../lib/firebase-admin");
const { POST: signup } = await import("../app/api/auth/signup/route");
const { verifyAuthenticated } = await import("../lib/auth-helpers");
const { createCustomerProfile } = await import("../lib/user-profile");

let failed = 0;
let total = 0;
function check(name: string, ok: boolean, detail = "") {
  total += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`);
}

async function callSignup(body: unknown, ip = "203.0.113.7") {
  const response = await signup(
    new NextRequest("http://localhost/api/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify(body),
    })
  );
  return { status: response.status, body: await response.json() };
}

/** What the browser does with what it is given: trade it at the Auth emulator. */
async function idTokenFrom(path: string, payload: object): Promise<string> {
  const response = await fetch(`http://${AUTH}/identitytoolkit.googleapis.com/v1/${path}?key=fake`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, returnSecureToken: true }),
  });
  return (await response.json()).idToken;
}

const profile = (uid: string) => adminDb.collection("users").doc(uid).get();

/* ------------------------------------------------------ one request makes all three */

const first = await callSignup({ email: "  Buyer@Example.com ", password: "secret1" });
check("a new address is created", first.status === 200 && typeof first.body.data?.token === "string", JSON.stringify(first.body));

const made = await adminAuth.getUserByEmail("buyer@example.com").catch(() => null);
check("the login exists, under the trimmed lower-case address", Boolean(made));
if (made) {
  const doc = await profile(made.uid);
  check("the profile exists before the browser has done anything", doc.exists);
  check("the profile is a customer", doc.data()?.role === "customer", String(doc.data()?.role));
  check("the claims are set", made.customClaims?.role === "customer", JSON.stringify(made.customClaims));

  const idToken = await idTokenFrom("accounts:signInWithCustomToken", { token: first.body.data.token });
  const signedIn = await verifyAuthenticated(`Bearer ${idToken}`);
  check("the token signs in as that account, with its role", signedIn.uid === made.uid && signedIn.role === "customer");
}

/* ------------------------------------------------------------ a second try for the same address */

const again = await callSignup({ email: "buyer@example.com", password: "secret1" });
check("the same address again is EMAIL_EXISTS, for the form to sign in through", again.status === 409 && again.body.code === "EMAIL_EXISTS", JSON.stringify(again.body));
const viaPassword = await idTokenFrom("accounts:signInWithPassword", { email: "buyer@example.com", password: "secret1" });
check("and the password signs in to it", typeof viaPassword === "string" && viaPassword.length > 0);

/* ------------------------------------------------------------------- refusals */

const weak = await callSignup({ email: "short@example.com", password: "12345" });
check("a five-character password is refused", weak.status === 400 && weak.body.code === "WEAK_PASSWORD");
const bad = await callSignup({ email: "not-an-address", password: "secret1" });
check("a malformed address is refused", bad.status === 400 && bad.body.code === "INVALID_EMAIL");
check("neither made a login", !(await adminAuth.getUserByEmail("short@example.com").catch(() => null)));

let limitedAt = 0;
for (let i = 1; i <= 8 && !limitedAt; i++) {
  const r = await callSignup({ email: "buyer@example.com", password: "secret1" }, "203.0.113.99");
  if (r.status === 429) limitedAt = i;
}
check("one address hammered is rate limited", limitedAt > 0 && limitedAt <= 6, `limited at try ${limitedAt}`);

/* ------------------------------------------------- a login with no profile is repaired */

const orphan = await adminAuth.createUser({ email: "orphan@example.com", password: "secret1" });
check("setup: the orphan has no profile", !(await profile(orphan.uid)).exists);
const orphanToken = await idTokenFrom("accounts:signInWithPassword", { email: "orphan@example.com", password: "secret1" });

let repaired;
try {
  repaired = await verifyAuthenticated(`Bearer ${orphanToken}`);
} catch (error) {
  repaired = error as Error;
}
check("a login with no profile is let in, not refused", !(repaired instanceof Error), String(repaired));
check("as a customer", !(repaired instanceof Error) && repaired.role === "customer");
check("and its profile now exists", (await profile(orphan.uid)).exists);
check("with claims, so its next token needs no read", (await adminAuth.getUser(orphan.uid)).customClaims?.role === "customer");

/* ------------------------------------------------------- racing for one new account */

const raced = await adminAuth.createUser({ email: "raced@example.com", password: "secret1" });
const outcomes = await Promise.all(Array.from({ length: 6 }, () => createCustomerProfile(raced.uid, "raced@example.com")));
check(
  "six callers at once: exactly one creates (and sends the welcome)",
  outcomes.filter((o) => o === "created").length === 1,
  outcomes.join(",")
);

/* --------------------------------------- an existing profile is never overwritten */

const owner = await adminAuth.createUser({ email: "owner@example.com", password: "secret1" });
await adminDb.collection("users").doc(owner.uid).set({ uid: owner.uid, email: "owner@example.com", role: "owner", tenantId: "t1" });
check("an existing owner profile is left alone", (await createCustomerProfile(owner.uid, "owner@example.com")) === "exists");
check("and still says owner", (await profile(owner.uid)).data()?.role === "owner");

console.log(`\n${failed === 0 ? `All ${total} checks passed.` : `${failed} of ${total} checks failed.`}`);
process.exit(failed === 0 ? 0 : 1);
