/**
 * The way back: copies Postgres into Firestore, for a rollback after cutover.
 * docs/plans/supabase-migration.md, phase 5.
 *
 *   npm run pg:copy-back:test        rehearsal: staging into an emulator, compared with production
 *   npm run pg:copy-back -- --target production --into production --confirm-rollback
 *
 * The mapping is scripts/pg-copy/spec.mts, read backwards. Every row becomes
 * a whole document, written with set(): a document that exists is replaced,
 * one that does not is created. Documents Postgres has deleted (purged
 * ledgers) are left alone.
 *
 * Nulls: Postgres cannot tell a field that was null from one that was absent.
 * Where a Zod schema describes the document, null is written only if the
 * schema accepts it, so a parse never fails on a field that used to be
 * absent. Elsewhere null is written, unless the spec says `omitNulls`.
 *
 * `--into emulator` (what pg:copy-back:test runs, inside
 * `firebase emulators:exec`) then reads every collection back from the
 * emulator and compares it with production Firestore, field by field. The
 * differences it tolerates are listed with counts; anything else fails.
 */
import { getTableColumns, type Column } from "drizzle-orm";
import { Firestore } from "@google-cloud/firestore";
import type { ZodObject, ZodRawShape, ZodType } from "zod";
import { loadScriptEnv } from "../load-env.mjs";
import { describeUrl, targetFromArgs, pointAtTarget } from "../db-target.mjs";

const into = process.argv[process.argv.indexOf("--into") + 1];
if (!process.argv.includes("--into") || (into !== "emulator" && into !== "production")) {
  console.error("Say where: --into emulator, or --into production --confirm-rollback.");
  process.exit(1);
}
if (into === "production" && !process.argv.includes("--confirm-rollback")) {
  console.error("Writing into production Firestore is the rollback. Add --confirm-rollback if that is what this is.");
  process.exit(1);
}
// emulators:exec sets this for every Firestore client in the process. Take it
// for the target only, before the Admin SDK is loaded, so that `adminDb` still
// reads production for the comparison.
const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
delete process.env.FIRESTORE_EMULATOR_HOST;
if (into === "emulator" && !emulatorHost) {
  console.error("No emulator: run `npm run pg:copy-back:test`, which starts one.");
  process.exit(1);
}

loadScriptEnv();
const target = targetFromArgs();
const url = pointAtTarget(target);
const { adminDb } = await import("../../lib/firebase-admin");
const { Timestamp } = await import("firebase-admin/firestore");
const { db } = await import("../../lib/db");
const { SPECS, sourceLabel, pathMatches } = await import("./spec.mjs");
const schemas = await import("../../types/schemas");
type Spec = (typeof SPECS)[number];

const out: Firestore =
  into === "emulator"
    ? new Firestore({ projectId: process.env.GCLOUD_PROJECT ?? "demo-pg-copy", host: emulatorHost, ssl: false })
    : (adminDb as unknown as Firestore);
console.log(`Postgres ${target} (${describeUrl(url)}) -> Firestore ${into}${into === "emulator" ? ` at ${emulatorHost}` : ""}`);

const ZOD: Record<string, ZodObject<ZodRawShape>> = {
  tenants: schemas.TenantSchema,
  users: schemas.UserSchema,
  routers: schemas.RouterSchema,
  locations: schemas.LocationSchema,
  plans: schemas.PlanSchema,
  vouchers: schemas.VoucherSchema,
  payments: schemas.PaymentSchema,
  customers: schemas.TenantCustomerSchema,
  voucherCredentials: schemas.VoucherCredentialSchema,
  billingPlans: schemas.BillingPlanSchema,
  addons: schemas.AddonSchema,
  entitlements: schemas.AddonEntitlementSchema,
  feeWaivers: schemas.FeeWaiverSchema,
  coupons: schemas.CouponSchema,
  platformConfig: schemas.PlatformConfigSchema,
};

function writesNull(spec: Spec, field: string): boolean {
  if (spec.omitNulls) return false;
  const zod = ZOD[spec.name]?.shape[field] as ZodType | undefined;
  return zod ? zod.safeParse(null).success : true;
}

/** ISO strings at the spec's nested date paths become Dates again. */
function restoreDates(spec: Spec, value: unknown, path: string[]): unknown {
  if (typeof value === "string" && (spec.nestedDates ?? []).some((p) => pathMatches(p, path))) return new Date(value);
  if (Array.isArray(value)) return value.map((v) => restoreDates(spec, v, [...path, "[]"]));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, restoreDates(spec, v, [...path, k])]),
    );
  }
  return value;
}

function pathOf(spec: Spec, tenantId: string | null, id: string): string {
  return "top" in spec.from ? `${spec.from.top}/${id}` : `tenants/${tenantId}/${spec.from.sub}/${id}`;
}

function docsFor(spec: Spec, rows: Record<string, unknown>[]) {
  if (spec.explode) {
    return spec.explode.toDocs(rows).map((d) => ({ path: pathOf(spec, d.tenantId, d.id), data: d.data }));
  }
  const columns = getTableColumns(spec.table) as Record<string, Column>;
  const fieldOf = Object.fromEntries(Object.entries(spec.rename ?? {}).map(([f, c]) => [c, f]));
  return rows.map((row) => {
    const data: Record<string, unknown> = {};
    const tenantId = (row.tenantId as string | undefined) ?? null;
    for (const key of Object.keys(columns)) {
      const value = row[key];
      if (key === spec.idColumn) {
        if (spec.idInDoc) data[fieldOf[key] ?? key] = value;
        continue;
      }
      if (key === "tenantId" && "sub" in spec.from) {
        if (spec.tenantIdInDoc) data.tenantId = value;
        continue;
      }
      if (key === spec.rest) {
        Object.assign(data, restoreDates(spec, value, [key]) as Record<string, unknown>);
        continue;
      }
      const field = fieldOf[key] ?? key;
      if (value === null || value === undefined) {
        if (writesNull(spec, field)) data[field] = null;
        continue;
      }
      data[field] = columns[key].columnType === "PgJsonb" ? restoreDates(spec, value, [key]) : value;
    }
    return { path: pathOf(spec, tenantId, String(row[spec.idColumn])), data };
  });
}

/* ------------------------------------------------------------------ write */

let written = 0;
const docsBySpec = new Map<Spec, { path: string; data: Record<string, unknown> }[]>();
for (const spec of SPECS) {
  const rows = (await db().select().from(spec.table)) as Record<string, unknown>[];
  const docs = docsFor(spec, rows);
  docsBySpec.set(spec, docs);
  for (let i = 0; i < docs.length; i += 400) {
    const batch = out.batch();
    for (const d of docs.slice(i, i + 400)) batch.set(out.doc(d.path), d.data);
    await batch.commit();
  }
  written += docs.length;
}
console.log(`Wrote ${written} documents.`);
if (into === "production") process.exit(0);

/* --------------------------------------- compare the emulator with production */

const ms = (v: unknown): unknown => {
  if (v instanceof Timestamp || (v && typeof (v as { toMillis?: unknown }).toMillis === "function")) {
    return (v as { toMillis(): number }).toMillis();
  }
  if (Array.isArray(v)) return v.map(ms);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, ms((v as Record<string, unknown>)[k])]));
  }
  return v;
};
const same = (a: unknown, b: unknown) => JSON.stringify(ms(a)) === JSON.stringify(ms(b));

const tolerated = new Map<string, number>();
const tolerate = (msg: string) => tolerated.set(msg, (tolerated.get(msg) ?? 0) + 1);
const failures: string[] = [];
const fail = (msg: string) => failures.length < 60 && failures.push(msg);

const columnDefault = (spec: Spec, field: string): unknown => {
  const col = (getTableColumns(spec.table) as Record<string, Column>)[spec.rename?.[field] ?? field];
  if (!col?.hasDefault || col.default === undefined) return undefined;
  // A SQL default here is only ever an empty array ('{}'), as in lib/db-schema.ts.
  const isSql = typeof col.default === "object" && col.default !== null && "queryChunks" in col.default;
  return isSql ? [] : col.default;
};

for (const spec of SPECS) {
  const label = sourceLabel(spec.from);
  const read = async (fs: Firestore | typeof adminDb) => {
    const snap =
      "top" in spec.from
        ? await (fs as Firestore).collection(spec.from.top).get()
        : await (fs as Firestore).collectionGroup(spec.from.sub).get();
    return new Map(snap.docs.map((d) => [d.ref.path, d.data()]));
  };
  const [orig, back] = await Promise.all([read(adminDb), read(out)]);
  for (const path of orig.keys()) {
    if (!back.has(path)) {
      // An empty code index has no rows, so there is nothing to copy back; the
      // rollback leaves the production document as it is.
      const emptyIndex = spec.explode && ((orig.get(path)?.entries as unknown[] | undefined)?.length ?? 0) === 0;
      if (emptyIndex) tolerate(`${label}: empty, so no rows to copy back (left as it is)`);
      else tolerate(`${label}: in production, not in Postgres (written after the copy)`);
    }
  }
  for (const [path, b] of back) {
    const a = orig.get(path);
    if (!a) {
      fail(`${path}: copied back but not in production`);
      continue;
    }
    for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const av = a[field];
      const bv = b[field];
      if (same(av, bv)) continue;
      if (!(field in a) && bv === null) tolerate(`${label}.${field}: absent, now null`);
      else if (!(field in a) && same(bv, columnDefault(spec, field))) tolerate(`${label}.${field}: absent, now its default`);
      else if (spec.name === "users" && field === "role" && av === "admin" && bv === "owner") tolerate(`users.role: "admin" normalised to "owner"`);
      else if (spec.explode && field === "updatedAt") tolerate(`${label}.updatedAt: rewritten`);
      else fail(`${path}: "${field}" differs`);
    }
  }
}

if (tolerated.size) {
  console.log("\nTolerated differences:");
  for (const [msg, n] of [...tolerated].sort()) console.log(`  ${msg}  (x${n})`);
}
if (failures.length) {
  console.error(`\nRound trip FAILED, ${failures.length}${failures.length === 60 ? "+" : ""} difference(s):`);
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`\nRound trip OK: ${written} documents match production, apart from the tolerated differences above.`);
process.exit(0);
