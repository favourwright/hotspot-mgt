/**
 * The private-MAC check the captive portal's warning hangs off.
 *
 * The failure this pins is the one that has no symptom: a check that says
 * "private" for every address shows a warning to every customer on every
 * network, and a check that says "not private" for every address silently
 * never warns. Both look identical from a terminal, so the cases below are
 * enumerated rather than sampled.
 *
 * Run: npm run test:mac-address
 */
const { isPrivateMacAddress } = await import("../lib/mac-address");

let failed = 0;

function check(label: string, actual: unknown, expected: unknown) {
  const ok = actual === expected;
  if (!ok) failed += 1;
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `  got ${String(actual)}, expected ${String(expected)}`}`
  );
}

// ------------------------------------------------ real hardware addresses

// Burned-in addresses from real vendors. None has the locally-administered
// bit, and every one of these has to read as not private.
const hardware = [
  "00:1A:2B:3C:4D:5E",
  "B8:27:EB:11:22:33",
  "3C:5A:B4:00:11:22",
  "44:65:0D:AA:BB:CC",
  "AC:DE:48:00:11:22",
  "D4:6A:6A:11:22:33",
  "F0:18:98:AA:BB:CC",
  "84:CC:A8:00:00:01",
];

for (const mac of hardware) {
  check(`${mac} is hardware, not private`, isPrivateMacAddress(mac), false);
}

// ------------------------------------------------------ private addresses

// The second hex digit carries the bit, so 2, 6, A and E (in either case)
// are the four that mark the address as made up.
const privateAddresses = [
  ["02:00:00:00:00:01", "02"],
  ["06:11:22:33:44:55", "06"],
  ["0A:11:22:33:44:55", "0A"],
  ["0a:11:22:33:44:55", "0a"],
  ["0E:11:22:33:44:55", "0E"],
  ["12:34:56:78:9A:BC", "12 (2 as the first digit)"],
  ["3A:AA:BB:CC:DD:EE", "3A"],
  ["5E:AA:BB:CC:DD:EE", "5E"],
  ["7A:AA:BB:CC:DD:EE", "7A"],
  ["9E:AA:BB:CC:DD:EE", "9E"],
  ["AA:BB:CC:DD:EE:FF", "AA (all bits set)"],
  ["FE:11:22:33:44:55", "FE"],
  ["E2:11:22:33:44:55", "E2"],
  ["C6:11:22:33:44:55", "C6"],
  ["B2:11:22:33:44:55", "B2"],
];

for (const [mac, why] of privateAddresses) {
  check(`${mac} is private (${why})`, isPrivateMacAddress(mac), true);
}

// The other half of the second nibble: bit 1 clear, so hardware.
const hardwareSecondNibble = [
  ["00", "0"],
  ["04", "4"],
  ["08", "8"],
  ["0C", "c"],
  ["10", "1"],
  ["54", "5"],
  ["98", "9"],
  ["F4", "f"],
  ["40", "0"],
  ["CC", "c"],
];

for (const [first, digit] of hardwareSecondNibble) {
  const mac = `${first}:AA:BB:CC:DD:EE`;
  check(`${mac} is hardware (second nibble ${digit})`, isPrivateMacAddress(mac), false);
}

// ------------------------------------------------------ shape and tolerance

check(
  "dash-separated is understood",
  isPrivateMacAddress("9A-11-22-33-44-55"),
  true
);
check(
  "lower case matches upper case",
  isPrivateMacAddress("aa:bb:cc:dd:ee:ff"),
  isPrivateMacAddress("AA:BB:CC:DD:EE:FF")
);
check(
  "surrounding whitespace is ignored",
  isPrivateMacAddress("  0A:11:22:33:44:55 "),
  true
);
check("single-digit octet is understood", isPrivateMacAddress("A:11:22:33:44:55"), true);
check("single-digit octet, bit clear", isPrivateMacAddress("8:11:22:33:44:55"), false);

// ------------------------------------------------------------- no address

for (const empty of [null, undefined, "", "   "]) {
  check(`${JSON.stringify(empty)} is not private`, isPrivateMacAddress(empty), false);
}

for (const junk of ["not a mac", "GG:11:22:33:44:55", "x2:11:22:33:44:55", "0G:11:22:33:44:55"]) {
  check(`"${junk}" is not private`, isPrivateMacAddress(junk), false);
}

console.log(failed === 0 ? "\nAll MAC checks passed." : `\n${failed} check(s) failed.`);
if (failed > 0) process.exit(1);
