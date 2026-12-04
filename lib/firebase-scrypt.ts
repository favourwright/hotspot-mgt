/**
 * Firebase Auth's password hashes, verified without Firebase.
 *
 * Imported accounts keep the hash Firebase made (scripts/auth-import.mts), so
 * nobody has to reset a password at the move. The first sign-in checks it
 * here and replaces it with Better Auth's own (lib/auth.ts), so each one is
 * used once.
 *
 * Firebase's "modified scrypt": scrypt(password, salt + separator) gives a
 * key, and the stored hash is the project's signer key encrypted with it
 * (AES-256-CTR, zero IV). Algorithm and test vector: github.com/firebase/scrypt.
 *
 * The four parameters are the project's, from the console (Authentication,
 * Users, Password hash parameters). The signer key is a secret: env only,
 * never printed.
 */
import { createCipheriv, scrypt as scryptCb, timingSafeEqual } from "node:crypto";

export interface FirebaseHashParams {
  /** base64 */
  signerKey: string;
  /** base64 */
  saltSeparator: string;
  rounds: number;
  memCost: number;
}

/** How an imported hash is stored in auth_account.password. */
export const FIREBASE_HASH_PREFIX = "firebase$";

export function storedFirebaseHash(passwordHash: string, salt: string): string {
  return `${FIREBASE_HASH_PREFIX}${passwordHash}$${salt}`;
}

export function isFirebaseHash(stored: string): boolean {
  return stored.startsWith(FIREBASE_HASH_PREFIX);
}

/** The project's parameters from the environment, or null when they are not set. */
export function firebaseHashParams(): FirebaseHashParams | null {
  const signerKey = process.env.FIREBASE_HASH_SIGNER_KEY;
  const saltSeparator = process.env.FIREBASE_HASH_SALT_SEPARATOR;
  const rounds = Number(process.env.FIREBASE_HASH_ROUNDS);
  const memCost = Number(process.env.FIREBASE_HASH_MEM_COST);
  if (!signerKey || !saltSeparator || !rounds || !memCost) return null;
  return { signerKey, saltSeparator, rounds, memCost };
}

function scrypt(password: Buffer, salt: Buffer, n: number, r: number): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password, salt, 32, { N: n, r, p: 1, maxmem: 256 * n * r + 1024 * 1024 }, (error, key) =>
      error ? reject(error) : resolve(key)
    )
  );
}

/** Whether `password` matches a Firebase hash and salt (both base64). */
export async function verifyFirebasePassword(
  password: string,
  passwordHash: string,
  salt: string,
  params: FirebaseHashParams
): Promise<boolean> {
  const key = await scrypt(
    Buffer.from(password, "utf8"),
    Buffer.concat([Buffer.from(salt, "base64"), Buffer.from(params.saltSeparator, "base64")]),
    2 ** params.memCost,
    params.rounds
  );
  const cipher = createCipheriv("aes-256-ctr", key, Buffer.alloc(16, 0));
  const derived = Buffer.concat([cipher.update(Buffer.from(params.signerKey, "base64")), cipher.final()]);
  const expected = Buffer.from(passwordHash, "base64");
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

/** Checks a stored `firebase$hash$salt` value. False when the parameters are not configured. */
export async function verifyStoredFirebaseHash(stored: string, password: string): Promise<boolean> {
  const params = firebaseHashParams();
  if (!params) {
    console.error("[auth] an imported Firebase hash cannot be checked: FIREBASE_HASH_* is not set");
    return false;
  }
  const [passwordHash, salt] = stored.slice(FIREBASE_HASH_PREFIX.length).split("$");
  if (!passwordHash || !salt) return false;
  return verifyFirebasePassword(password, passwordHash, salt, params);
}
