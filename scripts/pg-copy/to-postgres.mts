/**
 * Copies every Firestore document into Postgres, then proves it.
 * docs/plans/supabase-migration.md, phase 2.
 *
 *   npm run pg:copy -- --target staging --dry-run   map and check, write nothing
 *   npm run pg:copy -- --target staging --reset     empty staging first (rehearsals)
 *   npm run pg:copy -- --target production          the cutover: production must be empty
 *
 * Reads production Firestore (scripts/load-env.mts). Firestore is never
 * written. The mapping is scripts/pg-copy/spec.mts, and anything it does not
 * account for stops the copy before a row is written: a field with no column,
 * a nested Timestamp at an unlisted path, a collection with no table, a value
 * of the wrong type, a row pointing at a tenant that does not exist.
 *
 * Writes happen in one transaction. Then three independent checks, any
 * failure exits 1:
 *   1. row counts per table equal the documents read;
 *   2. every row read back equals the row that was meant to be written,
 *      column by column;
 *   3. Firestore's own count() and sum() aggregations (separate queries, not
 *      the documents read above) equal the same totals in SQL: payments and
 *      voucher counts and kobo per tenant, revenue, charges, credits.
 *
 * Costs about one Firestore read per document, plus a few for aggregations.
 */
import { getTableColumns, sql, type Column, type Table } from "drizzle-orm";
import { loadScriptEnv } from "../load-env.mjs";
import { describeUrl, targetFromArgs, pointAtTarget } from "../db-target.mjs";

loadScriptEnv();
const target = targetFromArgs();
const url = pointAtTarget(target);
const dryRun = process.argv.includes("--dry-run");
const reset = process.argv.includes("--reset");
if (reset && target !== "staging") {
  console.error("--reset empties the database first, and is for staging rehearsals only.");
  process.exit(1);
}

const { adminDb } = await import("../../lib/firebase-admin");
const { AggregateField, Timestamp } = await import("firebase-admin/firestore");
const { db } = await import("../../lib/db");
const { SPECS, SKIPPED, sourceLabel, pathMatches } = await import("./spec.mjs");
type Spec = (typeof SPECS)[number];

console.log(`Firestore (production) -> Postgres ${target}: ${describeUrl(url)}${dryRun ? "  [dry run]" : ""}`);

/* ------------------------------------------------------------- problems */

const problems = new Map<string, number>();
const problem = (msg: string) => problems.set(msg, (problems.get(msg) ?? 0) + 1);
function stopIfProblems(stage: string) {
  if (problems.size === 0) return;
  console.error(`\n${stage}: ${problems.size} problem(s). Nothing was written.`);
  for (const [msg, n] of problems) console.error(`  ${msg}${n > 1 ? `  (x${n})` : ""}`);
  process.exit(1);
}

/* ---------------------------------------------------------- read Firestore */

type Doc = { id: string; tenantId: string | null; data: Record<string, unknown> };
const docsBySpec = new Map<Spec, Doc[]>();

const topNames = (await adminDb.listCollections()).map((c) => c.id);
const tenantSnap = await adminDb.collection("tenants").get();
const subNames = new Set<string>();
for (const tenant of tenantSnap.docs) for (const c of await tenant.ref.listCollections()) subNames.add(c.id);

const mapped = new Set(SPECS.map((s) => sourceLabel(s.from)));
for (const name of topNames) {
  if (!mapped.has(name) && !(name in SKIPPED)) problem(`top-level collection "${name}" has no spec`);
}
for (const name of subNames) {
  const label = `tenants/*/${name}`;
  if (!mapped.has(label) && !(label in SKIPPED)) problem(`subcollection "${label}" has no spec`);
}

for (const spec of SPECS) {
  const docs: Doc[] = [];
  if ("top" in spec.from) {
    const snap = await adminDb.collection(spec.from.top).get();
    for (const d of snap.docs) docs.push({ id: d.id, tenantId: null, data: d.data() });
  } else {
    const snap = await adminDb.collectionGroup(spec.from.sub).get();
    for (const d of snap.docs) {
      const parent = d.ref.parent.parent;
      if (!parent || parent.parent.id !== "tenants" || parent.parent.parent) {
        problem(`${d.ref.path}: a "${spec.from.sub}" document outside tenants/{id}/`);
        continue;
      }
      docs.push({ id: d.id, tenantId: parent.id, data: d.data() });
    }
  }
  docsBySpec.set(spec, docs);
}
const docCount = [...docsBySpec.values()].reduce((n, d) => n + d.length, 0);
console.log(`Read ${docCount} documents from ${SPECS.length} collections.`);

/* ------------------------------------------------------------- map to rows */

function isTimestamp(v: unknown): v is InstanceType<typeof Timestamp> {
  return v instanceof Timestamp;
}

/** A jsonb value: Timestamps become ISO strings, but only at listed paths. */
function toJson(spec: Spec, value: unknown, path: string[]): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (isTimestamp(value) || value instanceof Date) {
    const listed = (spec.nestedDates ?? []).some((p) => pathMatches(p, path));
    if (!listed) problem(`${spec.name}: Timestamp at "${path.join(" > ")}" is not in nestedDates`);
    return (isTimestamp(value) ? value.toDate() : value).toISOString();
  }
  if (Array.isArray(value)) return value.map((v) => toJson(spec, v, [...path, "[]"]));
  if (typeof value === "object") {
    const ctor = (value as object).constructor?.name;
    if (ctor !== "Object") {
      problem(`${spec.name}: a ${ctor} at "${path.join(" > ")}" cannot go into jsonb`);
      return null;
    }
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, toJson(spec, v, [...path, k])]),
    );
  }
  return value;
}

function toColumn(spec: Spec, key: string, col: Column, value: unknown): unknown {
  if (value === null) return null;
  const where = `${spec.name}.${key}`;
  switch (col.columnType) {
    case "PgTimestamp": {
      if (isTimestamp(value)) return value.toDate();
      if (value instanceof Date) return value;
      if (typeof value === "string" && !Number.isNaN(Date.parse(value))) return new Date(value);
      problem(`${where}: expected a time, found ${typeof value}`);
      return undefined;
    }
    case "PgInteger":
    case "PgBigInt53":
      if (typeof value === "number" && Number.isInteger(value)) return value;
      problem(`${where}: expected an integer, found ${JSON.stringify(value)?.slice(0, 20)}`);
      return undefined;
    case "PgDoublePrecision":
      if (typeof value === "number") return value;
      problem(`${where}: expected a number, found ${typeof value}`);
      return undefined;
    case "PgText":
      if (typeof value === "string") return value;
      problem(`${where}: expected text, found ${typeof value}`);
      return undefined;
    case "PgBoolean":
      if (typeof value === "boolean") return value;
      problem(`${where}: expected a boolean, found ${typeof value}`);
      return undefined;
    case "PgArray":
      if (Array.isArray(value) && value.every((v) => v === null || typeof v !== "object")) return value;
      problem(`${where}: expected an array of plain values`);
      return undefined;
    case "PgJsonb":
      return toJson(spec, value, [key]);
    default:
      problem(`${where}: unhandled column type ${col.columnType}`);
      return undefined;
  }
}

const rowsBySpec = new Map<Spec, Record<string, unknown>[]>();
for (const spec of SPECS) {
  const columns = getTableColumns(spec.table) as Record<string, Column>;
  const rows: Record<string, unknown>[] = [];
  for (const doc of docsBySpec.get(spec)!) {
    if (spec.explode) {
      for (const field of Object.keys(doc.data)) {
        if (field !== "entries" && !(spec.drop && field in spec.drop)) problem(`${spec.name}: field "${field}" has no column`);
      }
      rows.push(...spec.explode.toRows(doc.id, doc.data, doc.tenantId!));
      continue;
    }
    const hasIdField = Object.keys(doc.data).some((f) => (spec.rename?.[f] ?? f) === spec.idColumn);
    if (hasIdField !== !!spec.idInDoc) problem(`${spec.name}: idInDoc should be ${hasIdField}`);
    if (doc.tenantId !== null && "tenantId" in doc.data !== !!spec.tenantIdInDoc) {
      problem(`${spec.name}: tenantIdInDoc should be ${"tenantId" in doc.data}`);
    }
    const row: Record<string, unknown> = { [spec.idColumn]: doc.id };
    const rest: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(doc.data)) {
      const key = spec.rename?.[field] ?? field;
      if (key === spec.idColumn) {
        if (value !== doc.id) problem(`${spec.name}: field "${field}" differs from the document id`);
        continue;
      }
      if (key === "tenantId" && doc.tenantId !== null) {
        if (value !== doc.tenantId) problem(`${spec.name}: tenantId field differs from the tenant in the path`);
        continue;
      }
      if (key in columns && key !== spec.rest) {
        const converted = toColumn(spec, key, columns[key], value);
        if (converted !== undefined) row[key] = converted;
      } else if (spec.drop && field in spec.drop) {
        // Dropped on purpose; see the spec.
      } else if (spec.rest) {
        rest[field] = toJson(spec, value, [spec.rest, field]);
      } else {
        problem(`${spec.name}: field "${field}" has no column`);
      }
    }
    if (spec.rest) row[spec.rest] = rest;
    if (doc.tenantId !== null) row.tenantId = doc.tenantId;
    spec.normalise?.(row);
    for (const [key, col] of Object.entries(columns)) {
      if (row[key] === undefined && col.notNull && !col.hasDefault) problem(`${spec.name}.${key}: missing, and required`);
    }
    rows.push(row);
  }
  rowsBySpec.set(spec, rows);
}

// Every row naming a tenant must name one that exists: the foreign keys
// would refuse it anyway, but this says which rows, before anything is sent.
const tenantIds = new Set(tenantSnap.docs.map((d) => d.id));
for (const [spec, rows] of rowsBySpec) {
  const hasFk = "sub" in spec.from || spec.name === "users";
  if (!hasFk) continue;
  for (const row of rows) {
    const id = row.tenantId as string | null | undefined;
    if (id && !tenantIds.has(id)) problem(`${spec.name}: row for tenant "${id}", which does not exist`);
  }
}

stopIfProblems("Mapping");

const rowCount = [...rowsBySpec.values()].reduce((n, r) => n + r.length, 0);
console.log("\nRows per table:");
for (const [spec, rows] of rowsBySpec) {
  if (rows.length) console.log(`  ${spec.name.padEnd(22)} ${String(rows.length).padStart(6)}`);
}
console.log(`  ${"total".padEnd(22)} ${String(rowCount).padStart(6)}`);
if (dryRun) {
  console.log("\nDry run: mapping is clean. Nothing written.");
  process.exit(0);
}

/* ------------------------------------------------------------------ write */

const counts = async () => {
  const out = new Map<Spec, number>();
  for (const spec of SPECS) {
    const [r] = await db().select({ n: sql<number>`count(*)::int` }).from(spec.table);
    out.set(spec, r.n);
  }
  return out;
};

const before = await counts();
const occupied = [...before].filter(([, n]) => n > 0);
if (occupied.length) {
  if (!reset) {
    console.error(`\nThe target is not empty (${occupied.map(([s, n]) => `${s.name}: ${n}`).join(", ")}).`);
    console.error("Refusing to copy over existing data. On staging, --reset empties it first.");
    process.exit(1);
  }
  const names = SPECS.map((s) => `app.${sqlName(s.table)}`).join(", ");
  await db().execute(sql.raw(`TRUNCATE ${names}`));
  console.log("\nStaging emptied (--reset).");
}

function sqlName(table: Table): string {
  return (table as unknown as Record<symbol, string>)[Symbol.for("drizzle:Name")];
}

await db().transaction(async (tx) => {
  for (const [spec, rows] of rowsBySpec) {
    for (let i = 0; i < rows.length; i += 200) {
      await tx.insert(spec.table).values(rows.slice(i, i + 200) as never);
    }
  }
});
console.log(`\nWrote ${rowCount} rows in one transaction.`);

/* ----------------------------------------------------------------- verify */

const failures: string[] = [];

// 1. Counts.
const after = await counts();
for (const [spec, rows] of rowsBySpec) {
  if (after.get(spec) !== rows.length) failures.push(`${spec.name}: ${after.get(spec)} rows, expected ${rows.length}`);
}

// 2. Every row read back, column by column. jsonb does not keep key order,
// so objects are compared with their keys sorted.
const canonical = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canonical)
    : v && typeof v === "object" && !(v instanceof Date)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]))
      : v;
const comparable = (v: unknown): unknown =>
  v instanceof Date ? v.toISOString() : v === undefined ? null : JSON.stringify(canonical(v));
for (const [spec, rows] of rowsBySpec) {
  const columns = getTableColumns(spec.table) as Record<string, Column>;
  const keyOf = (r: Record<string, unknown>) =>
    spec.explode ? `${r.routerId}|${r.username}` : `${r.tenantId ?? ""}|${r[spec.idColumn]}`;
  const stored = new Map((await db().select().from(spec.table)).map((r) => [keyOf(r), r as Record<string, unknown>]));
  let differing = 0;
  for (const want of rows) {
    const got = stored.get(keyOf(want));
    if (!got) {
      failures.push(`${spec.name}: row ${keyOf(want)} missing after the write`);
      continue;
    }
    for (const key of Object.keys(columns)) {
      if (want[key] === undefined) continue; // Not in the document: the column default applies.
      if (comparable(want[key]) !== comparable(got[key])) {
        differing++;
        if (differing <= 3) failures.push(`${spec.name}.${key}: row ${keyOf(want)} reads back differently`);
      }
    }
  }
  if (differing > 3) failures.push(`${spec.name}: ${differing} differing values in all`);
}

// 3. Firestore's own aggregations against SQL, per tenant. Count and sum are
// separate queries on purpose: in one aggregation, Firestore counts only the
// documents that have the summed field (151 vouchers with cashSaleKobo, not 451).
const fsAgg = async (q: FirebaseFirestore.Query, field?: string) => {
  const n = (await q.count().get()).data().count;
  const s = field ? ((await q.aggregate({ s: AggregateField.sum(field) }).get()).data().s ?? 0) : 0;
  return { n, s };
};
const pgAgg = async (table: string, sumCol: string | null, tenantId: string | null) => {
  const sumExpr = sumCol ? `coalesce(sum(${sumCol}), 0)::bigint` : "0";
  const where = tenantId ? sql` where tenant_id = ${tenantId}` : sql``;
  const [r] = await db().execute<{ n: number; s: string }>(
    sql`select count(*)::int as n, ${sql.raw(sumExpr)} as s from ${sql.raw(`app.${table}`)}${where}`,
  );
  return { n: Number(r.n), s: Number(r.s) };
};
const agree = async (label: string, fs: Promise<{ n: number; s: number }>, pg: Promise<{ n: number; s: number }>) => {
  const [a, b] = await Promise.all([fs, pg]);
  if (a.n !== b.n || a.s !== b.s) failures.push(`${label}: Firestore ${a.n} / ${a.s}, Postgres ${b.n} / ${b.s}`);
};

for (const tenant of tenantSnap.docs) {
  const t = tenant.id;
  const at = (sub: string) => adminDb.collection(`tenants/${t}/${sub}`);
  await agree(`payments of ${t} (count / amount)`, fsAgg(at("payments"), "amount"), pgAgg("payments", "amount", t));
  await agree(`vouchers of ${t} (count / cash kobo)`, fsAgg(at("vouchers"), "cashSaleKobo"), pgAgg("vouchers", "cash_sale_kobo", t));
  await agree(`customers of ${t} (count / spent)`, fsAgg(at("customers"), "totalSpent"), pgAgg("customers", "total_spent", t));
  await agree(`credits of ${t} (count / balance)`, fsAgg(at("credits"), "balance"), pgAgg("credits", "balance", t));
}
await agree("platformRevenue (count / kobo)", fsAgg(adminDb.collection("platformRevenue"), "amountKobo"), pgAgg("platform_revenue", "amount_kobo", null));
await agree("billingCharges (count / kobo)", fsAgg(adminDb.collection("billingCharges"), "amountKobo"), pgAgg("billing_charges", "amount_kobo", null));
await agree("users (count)", fsAgg(adminDb.collection("users")), pgAgg("users", null, null));
await agree("tenants (count)", fsAgg(adminDb.collection("tenants")), pgAgg("tenants", null, null));

if (failures.length) {
  console.error(`\nVerification FAILED, ${failures.length} problem(s):`);
  for (const f of failures) console.error(`  ${f}`);
  console.error("\nThe rows are written. On staging, rerun with --reset after fixing the cause.");
  process.exit(1);
}
console.log(`Verified: counts for ${SPECS.length} tables, ${rowCount} rows read back, and Firestore's totals for ${tenantSnap.size} tenants.`);
process.exit(0);
