/**
 * The once-per-crossing rules for the customer-limit emails, without
 * Firestore. The same rules against a real database, alongside the refusal
 * itself, are in test-customer-limit.mts.
 *
 * Run: npm run test:customer-limit-notice
 */
import {
  customerLimitLevel,
  decideCustomerLimitNotice,
  parseCustomerLimitNotice,
  type CustomerLimitNotice,
} from "../lib/customer-limit-notice";

let failures = 0;
let passed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed++;
  else {
    failures++;
    console.log(`FAIL  ${name}${detail ? `: ${detail}` : ""}`);
  }
}

const DAY = 24 * 60 * 60 * 1000;
const now = new Date("2026-11-29T12:00:00Z");
const ago = (days: number) => new Date(now.getTime() - days * DAY);
const approaching = (limit: number, sentAt = ago(1)): CustomerLimitNotice => ({ level: "approaching", limit, sentAt, reminded: false });
const reached = (limit: number, sentAt = ago(1), reminded = false): CustomerLimitNotice => ({ level: "reached", limit, sentAt, reminded });
const decide = (count: number, limit: number, stored: CustomerLimitNotice | null, at = now) =>
  decideCustomerLimitNotice(count, limit, stored, at);
const kept = (d: { write: { kind: string } }) => d.write.kind === "keep";
const cleared = (d: { write: { kind: string } }) => d.write.kind === "clear";

check("79 of 100 is nothing", customerLimitLevel(79, 100) === null);
check("80 of 100 is approaching", customerLimitLevel(80, 100) === "approaching");
check("99 of 100 is approaching", customerLimitLevel(99, 100) === "approaching");
check("100 of 100 is reached", customerLimitLevel(100, 100) === "reached");
check("over the limit is reached", customerLimitLevel(130, 100) === "reached");
check("a limit of one goes straight to reached", customerLimitLevel(1, 1) === "reached");

// Walk a tenant with a limit of 100 from 70 to 110 one customer at a time:
// two emails in all, where there used to be one per customer from 80 up.
{
  let stored: CustomerLimitNotice | null = null;
  const sent: string[] = [];
  for (let count = 70; count <= 110; count++) {
    const d = decide(count, 100, stored);
    if (d.send) sent.push(`${d.send}@${count}`);
    if (d.write.kind === "set") stored = { level: d.write.level, limit: d.write.limit, sentAt: now, reminded: false };
  }
  check("a climb from 70 to 110 sends two emails", sent.join(",") === "approaching@80,reached@100", sent.join(","));
}

{
  const d = decide(99, 100, reached(100));
  check("back to 99 after reached sends nothing and keeps the stamp", d.send === null && kept(d));
}
{
  const d = decide(100, 100, reached(100));
  check("100 again after a dip to 99 sends nothing", d.send === null && kept(d));
}
{
  const d = decide(79, 100, reached(100));
  check("below 80% clears the stamp", d.send === null && cleared(d));
}
{
  const d = decide(50, 100, null);
  check("below 80% with nothing stored writes nothing", d.send === null && kept(d));
}
{
  const d = decide(80, 100, null);
  check("climbing again after a clear announces again", d.send === "approaching");
}
{
  const d = decide(100, 100, approaching(100));
  check("reached after approaching is sent", d.send === "reached");
}
{
  // Upgraded from 100 to 200 while at the limit: 170 of 200 is a new crossing.
  const d = decide(170, 200, reached(100));
  check("a new limit is a new crossing", d.send === "approaching" && d.write.kind === "set" && d.write.limit === 200);
}
{
  // Downgraded from 200 to 100 with 150 active: told once that they are full.
  const d = decide(150, 100, approaching(200));
  check("a downgrade past the limit sends reached", d.send === "reached");
}
{
  const d = decide(100, 200, reached(100));
  check("an upgrade that leaves them below 80% clears", d.send === null && cleared(d));
}

check("parses a stored notice", parseCustomerLimitNotice({ level: "reached", limit: 5, sentAt: new Date() })?.limit === 5);
check("ignores an absent notice", parseCustomerLimitNotice(undefined) === null);
check("ignores a malformed notice", parseCustomerLimitNotice({ level: "full", limit: 5 }) === null);

// The one reminder.
check("still at the limit after three days: the reminder", decide(100, 100, reached(100, ago(3))).send === "reminder");
check("and it is recorded", decide(100, 100, reached(100, ago(3))).write.kind === "remind");
check("not before three days", decide(100, 100, reached(100, ago(2.9))).send === null);
check("only once", decide(100, 100, reached(100, ago(10), true)).send === null);
check("not while wobbling at 99", decide(99, 100, reached(100, ago(10))).send === null);
check("over the limit counts as still full", decide(120, 100, reached(100, ago(5))).send === "reminder");
check("not without a sent time", decide(100, 100, { ...reached(100), sentAt: null }).send === null);
check("a new limit starts a new crossing, not a reminder", decide(150, 100, reached(200, ago(10))).send === "reached");
{
  // Reached, reminded, dropped below 80%, climbed back: both again.
  const back = decide(100, 100, null);
  check("after a reset the next crossing sends reached again", back.send === "reached");
  check(
    "and its reminder starts over",
    decide(100, 100, reached(100, ago(4), false)).send === "reminder"
  );
}
check("parses reminded", parseCustomerLimitNotice({ level: "reached", limit: 5, reminded: true })?.reminded === true);
check("a stamp from before reminders has not reminded", parseCustomerLimitNotice({ level: "reached", limit: 5 })?.reminded === false);
check("reads a Firestore timestamp", parseCustomerLimitNotice({ level: "reached", limit: 5, sentAt: { toDate: () => ago(2) } })?.sentAt?.getTime() === ago(2).getTime());

console.log(failures === 0 ? `All ${passed} cases passed.` : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
