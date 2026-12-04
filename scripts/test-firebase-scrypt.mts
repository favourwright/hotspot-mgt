/**
 * Firebase's modified scrypt against the example in github.com/firebase/scrypt,
 * so a wrong reading of the algorithm fails here and not on every imported
 * account at cutover.
 *
 *   npm run test:firebase-scrypt
 */
import { verifyFirebasePassword } from "../lib/firebase-scrypt";

const params = {
  signerKey: "jxspr8Ki0RYycVU8zykbdLGjFQ3McFUH0uiiTvC8pVMXAn210wjLNmdZJzxUECKbm0QsEmYUSDzZvpjeJ9WmXA==",
  saltSeparator: "Bw==",
  rounds: 8,
  memCost: 14,
};
const salt = "42xEC+ixf3L2lw==";
const hash = "lSrfV15cpx95/sZS2W9c9Kp6i/LVgQNDNC/qzrCnh1SAyZvqmZqAjTdn3aoItz+VHjoZilo78198JAdRuid5lQ==";

let failed = 0;
function check(name: string, ok: boolean) {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
}

check("the right password matches", await verifyFirebasePassword("user1password", hash, salt, params));
check("a wrong password does not", !(await verifyFirebasePassword("user1passwore", hash, salt, params)));
check("a wrong salt does not", !(await verifyFirebasePassword("user1password", hash, "42xEC+ixf3L2lA==", params)));
process.exit(failed ? 1 : 0);
