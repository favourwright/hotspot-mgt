/**
 * Header sorting and the Transactions plan filter, end to end: the rules in lib/table-sort.ts, and every
 * sort of every paged list walked page by page (lib/sorted-page.ts) and
 * compared with one raw read ordered the same way. Walking is the only
 * thing that proves a cursor works (docs/architecture.md, "The cursor,
 * and two traps").
 *
 * Read-only, so either target is safe:
 *
 *   npm run test:sorted-paging -- --target staging
 */
import { loadScriptEnv } from "./load-env.mjs";
import { pointAtTarget, targetFromArgs } from "./db-target.mjs";

const target = targetFromArgs();
loadScriptEnv();
pointAtTarget(target);

const { count, desc, eq } = await import("drizzle-orm");
const { db } = await import("../lib/db");
const { payments, vouchers } = await import("../lib/db-schema");
const { queryTransactions, searchSoldPlans, getTransactionTotals } = await import("../lib/transactions");
const { queryVouchers, NO_VOUCHER_FILTERS } = await import("../lib/vouchers-list");
const { TRANSACTION_SORTS, FAILED_VOUCHER_SORTS } = await import("../lib/list-sorts");
const { formatSort, parseSort, sortRows, toggleSort } = await import("../lib/table-sort");
type Direction = "asc" | "desc";

let failures = 0;
const fail = (message: string) => {
  failures++;
  console.error(`FAIL ${message}`);
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// --- The rules -------------------------------------------------------------

const COLS = { date: "desc", "last-retry": "desc", name: "asc" } as const;
const DEF = { column: "date", direction: "desc" } as const;
const ruleCases: Array<[string, boolean]> = [
  ["empty param is the default", same(parseSort(null, COLS, DEF), DEF)],
  ["unknown column is the default", same(parseSort("nope", COLS, DEF), DEF)],
  ["bare column takes its first direction", same(parseSort("name", COLS, DEF), { column: "name", direction: "asc" })],
  ["dashed column name", same(parseSort("last-retry-asc", COLS, DEF), { column: "last-retry", direction: "asc" })],
  ["bare dashed column", same(parseSort("last-retry", COLS, DEF), { column: "last-retry", direction: "desc" })],
  ["default formats to nothing", formatSort(DEF, COLS, DEF) === null],
  ["first direction formats bare", formatSort({ column: "name", direction: "asc" }, COLS, DEF) === "name"],
  ["other direction is suffixed", formatSort({ column: "date", direction: "asc" }, COLS, DEF) === "date-asc"],
  ["new column starts its way", same(toggleSort(DEF, "name", COLS), { column: "name", direction: "asc" })],
  ["same column reverses", same(toggleSort(DEF, "date", COLS), { column: "date", direction: "asc" })],
  ["round trip", (["date", "name", "last-retry"] as const).every((c) =>
    (["asc", "desc"] as const).every((d) => same(parseSort(formatSort({ column: c, direction: d }, COLS, DEF), COLS, DEF), { column: c, direction: d }))
  )],
];
const rows = [
  { id: "a", n: 2, s: "Plan 10" },
  { id: "b", n: null, s: "plan 2" },
  { id: "c", n: 2, s: "" },
  { id: "d", n: 1, s: "Plan 1" },
];
const read = { n: (r: (typeof rows)[number]) => r.n, s: (r: (typeof rows)[number]) => r.s };
ruleCases.push(
  ["numbers desc, ties stable, blanks last", sortRows(rows, { column: "n", direction: "desc" }, read).map((r) => r.id).join("") === "acdb"],
  ["numbers asc, blanks still last", sortRows(rows, { column: "n", direction: "asc" }, read).map((r) => r.id).join("") === "dacb"],
  ["text read as people read it", sortRows(rows, { column: "s", direction: "asc" }, read).map((r) => r.id).join("") === "dbac"],
  ["no sort keeps the order", sortRows(rows, null, read).map((r) => r.id).join("") === "abcd"],
);
for (const [label, ok] of ruleCases) if (!ok) fail(`rule: ${label}`);
console.log(`rules: ${ruleCases.length} checked`);

// --- The paged lists -------------------------------------------------------

const PAGE = 4;
const cmpId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0); // collate "C"

/** The order lib/sorted-page.ts promises, worked out in memory. */
function expectedOrder<T extends { id: string; createdAt: Date }>(
  all: T[],
  direction: Direction,
  value: ((row: T) => number | null) | null
): string[] {
  const newestFirst = (a: T, b: T) => b.createdAt.getTime() - a.createdAt.getTime() || cmpId(b.id, a.id);
  const sorted = [...all].sort((a, b) => {
    if (!value) return direction === "desc" ? newestFirst(a, b) : -newestFirst(a, b);
    const av = value(a);
    const bv = value(b);
    if (av === null || bv === null) return av === bv ? newestFirst(a, b) : av === null ? 1 : -1;
    return (direction === "desc" ? bv - av : av - bv) || newestFirst(a, b);
  });
  return sorted.map((r) => r.id);
}

async function walk(label: string, page: (cursor: string | null) => Promise<{ ids: string[]; next: string | null }>, expected: string[]) {
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 10_000; i++) {
    const { ids, next } = await page(cursor);
    seen.push(...ids);
    if (!next) break;
    cursor = next;
  }
  if (!same(seen, expected)) {
    const at = seen.findIndex((id, i) => id !== expected[i]);
    fail(`${label}: ${seen.length} walked vs ${expected.length} expected, first difference at ${at}`);
  } else {
    console.log(`ok ${label}: ${seen.length} rows`);
  }
}

// The tenant with the most of each, so the walk spans many pages.
async function busiest(table: typeof payments | typeof vouchers) {
  const [row] = await db()
    .select({ tenantId: table.tenantId, n: count() })
    .from(table)
    .groupBy(table.tenantId)
    .orderBy(desc(count()))
    .limit(1);
  return row?.tenantId ?? null;
}

const noFilters = { status: null, locationId: null, from: null, to: null };

const payTenant = await busiest(payments);
if (payTenant) {
  const all = await db().select({ id: payments.id, createdAt: payments.createdAt, amount: payments.amount }).from(payments).where(eq(payments.tenantId, payTenant));
  for (const column of Object.keys(TRANSACTION_SORTS) as Array<keyof typeof TRANSACTION_SORTS>) {
    for (const direction of ["desc", "asc"] as const) {
      await walk(
        `transactions by ${column} ${direction}`,
        async (cursor) => {
          const p = await queryTransactions({ tenantId: payTenant, filters: noFilters, cursor, pageSize: PAGE, sort: { column, direction } });
          return { ids: p.payments.map((x) => x.id), next: p.nextCursor };
        },
        expectedOrder(all, direction, column === "amount" ? (r) => r.amount : null)
      );
    }
  }
  // A cursor from one order is not a position in another: it reads as page one.
  const first = await queryTransactions({ tenantId: payTenant, filters: noFilters, pageSize: PAGE });
  if (first.nextCursor) {
    const crossed = await queryTransactions({ tenantId: payTenant, filters: noFilters, cursor: first.nextCursor, pageSize: PAGE, sort: { column: "amount", direction: "desc" } });
    const pageOne = await queryTransactions({ tenantId: payTenant, filters: noFilters, pageSize: PAGE, sort: { column: "amount", direction: "desc" } });
    if (!same(crossed.payments.map((x) => x.id), pageOne.payments.map((x) => x.id))) fail("a date cursor under the amount sort is not page one");
    else console.log("ok foreign cursor reads as page one");
  }

  // The plan filter: every sold plan listed with its true count, each
  // plan's pages walked under a sort, and the totals agreeing.
  const byPlan = new Map<string, { n: number; name: string; at: number }>();
  const named = await db()
    .select({ id: payments.id, planId: payments.planId, planName: payments.planName, createdAt: payments.createdAt })
    .from(payments)
    .where(eq(payments.tenantId, payTenant));
  for (const r of named) {
    const e = byPlan.get(r.planId) ?? { n: 0, name: "", at: -1 };
    e.n++;
    if (r.createdAt.getTime() >= e.at) Object.assign(e, { name: r.planName, at: r.createdAt.getTime() });
    byPlan.set(r.planId, e);
  }
  const listed = await searchSoldPlans(payTenant);
  const counts = listed.every((p) => byPlan.get(p.id)?.n === p.sales && byPlan.get(p.id)?.name === p.name);
  const ordered = listed.every((p, i) => i === 0 || listed[i - 1].sales >= p.sales);
  if (!counts || !ordered || listed.length !== Math.min(byPlan.size, 20)) fail("sold plans: counts, names or order");
  else console.log(`ok sold plans: ${listed.length} listed of ${byPlan.size}`);
  const top = listed[0];
  if (top) {
    const word = top.name.trim().slice(0, 3).toLowerCase();
    const found = await searchSoldPlans(payTenant, { term: word });
    const byId = await searchSoldPlans(payTenant, { id: top.id });
    const pct = await searchSoldPlans(payTenant, { term: "%" });
    if (!found.some((p) => p.id === top.id) || byId.length !== 1 || byId[0].id !== top.id || pct.length !== 0) {
      fail("sold plans: search, by id or literal %");
    } else console.log(`ok sold plans search "${word}", by id, literal %`);
    const filters = { ...noFilters, planId: top.id };
    const mine = all.filter((r) => named.find((n) => n.id === r.id)?.planId === top.id);
    await walk(
      `transactions of one plan by amount desc`,
      async (cursor) => {
        const p = await queryTransactions({ tenantId: payTenant, filters, cursor, pageSize: PAGE, sort: { column: "amount", direction: "desc" } });
        return { ids: p.payments.map((x) => x.id), next: p.nextCursor };
      },
      expectedOrder(mine, "desc", (r) => r.amount)
    );
    const totals = await getTransactionTotals({ tenantId: payTenant, filters });
    if (totals.count !== top.sales) fail(`plan totals: ${totals.count} vs ${top.sales}`);
    else console.log(`ok plan totals: ${totals.count}`);
  }
} else console.log("skip transactions: no payments");

// The failed queue's sorts, walked over all of a tenant's vouchers: the
// order does not depend on the status filter, and staging rarely has a
// failure to sort.
const vTenant = await busiest(vouchers);
if (vTenant) {
  const all = await db()
    .select({ id: vouchers.id, createdAt: vouchers.createdAt, retryCount: vouchers.retryCount, lastRetryAt: vouchers.lastRetryAt })
    .from(vouchers)
    .where(eq(vouchers.tenantId, vTenant));
  const values = {
    date: null,
    retries: (r: (typeof all)[number]) => r.retryCount,
    "last-retry": (r: (typeof all)[number]) => r.lastRetryAt?.getTime() ?? null,
  };
  for (const column of Object.keys(FAILED_VOUCHER_SORTS) as Array<keyof typeof FAILED_VOUCHER_SORTS>) {
    for (const direction of ["desc", "asc"] as const) {
      await walk(
        `vouchers by ${column} ${direction}`,
        async (cursor) => {
          const p = await queryVouchers({ tenantId: vTenant, filters: NO_VOUCHER_FILTERS, cursor, pageSize: 25, sort: { column, direction } });
          return { ids: p.vouchers.map((x) => x.id), next: p.nextCursor };
        },
        expectedOrder(all, direction, values[column])
      );
    }
  }
} else console.log("skip vouchers: none");

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
