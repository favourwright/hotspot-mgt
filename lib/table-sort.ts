/**
 * How a table is sorted from its column headers (`components/system/sort-head.tsx`),
 * the same on every list: in the browser for a list the page already holds
 * (`sortRows`), or by the server for a paged one, which takes the same
 * `SortState` and builds its own keyset.
 *
 * - **One press, one rule.** A new column starts in its natural direction
 *   (latest, largest, soonest), declared with the column; pressing it
 *   again reverses it.
 * - **In the URL** as `?sort=<column>` for that natural direction, or
 *   `<column>-asc` / `<column>-desc` for the other, and absent for the
 *   table's default, so a sorted view can be shared and survives a reload.
 * - **Blanks last**, whichever way: a row with no expiry or no retry yet
 *   is never "the soonest" or "the most recent".
 * - **Stable**: rows that tie keep the order the list gave them.
 *
 * The superadmin users list predates this and keeps its own named sorts
 * (`USER_SORTS`), which its API and links already use.
 */

export type SortDirection = "asc" | "desc";

export interface SortState<K extends string> {
  column: K;
  direction: SortDirection;
}

/** Each sortable column and the direction a first press gives it. */
export type SortColumns<K extends string> = Record<K, SortDirection>;

/** Reads `?sort=`. Anything unrecognised is the default, never an error. */
export function parseSort<K extends string>(
  value: string | null | undefined,
  columns: SortColumns<K>,
  fallback: SortState<K> | null
): SortState<K> | null {
  if (!value) return fallback;
  const match = /^(.+?)(?:-(asc|desc))?$/.exec(value);
  if (!match || !Object.hasOwn(columns, match[1])) return fallback;
  const column = match[1] as K;
  return { column, direction: (match[2] as SortDirection | undefined) ?? columns[column] };
}

/** What `?sort=` should say, or null to leave it out (the default). */
export function formatSort<K extends string>(
  state: SortState<K> | null,
  columns: SortColumns<K>,
  fallback: SortState<K> | null
): string | null {
  if (!state) return null;
  if (fallback && state.column === fallback.column && state.direction === fallback.direction) return null;
  return state.direction === columns[state.column] ? state.column : `${state.column}-${state.direction}`;
}

/** The state after pressing `column`'s header. */
export function toggleSort<K extends string>(
  state: SortState<K> | null,
  column: K,
  columns: SortColumns<K>
): SortState<K> {
  if (state?.column === column) {
    return { column, direction: state.direction === "asc" ? "desc" : "asc" };
  }
  return { column, direction: columns[column] };
}

/** The direction `SortHead` shows for `column`: null when it is not the one sorted by. */
export function directionOf<K extends string>(state: SortState<K> | null, column: K): SortDirection | null {
  return state?.column === column ? state.direction : null;
}

export type SortValue = number | string | null | undefined;

/**
 * `rows` sorted by `state`, a new array; the rows as given when `state` is
 * null. `values` reads each column's sortable value off a row: a number,
 * or a string compared as people read it ("Plan 2" before "Plan 10").
 */
export function sortRows<T, K extends string>(
  rows: readonly T[],
  state: SortState<K> | null,
  values: Record<K, (row: T) => SortValue>
): T[] {
  if (!state) return [...rows];
  const read = values[state.column];
  const sign = state.direction === "asc" ? 1 : -1;
  return rows
    .map((row, index) => ({ row, index, value: read(row) }))
    .sort((a, b) => {
      const aBlank = a.value === null || a.value === undefined || a.value === "";
      const bBlank = b.value === null || b.value === undefined || b.value === "";
      if (aBlank || bBlank) return aBlank === bBlank ? a.index - b.index : aBlank ? 1 : -1;
      const order =
        typeof a.value === "number" && typeof b.value === "number"
          ? a.value - b.value
          : collator.compare(String(a.value), String(b.value));
      return order === 0 ? a.index - b.index : order * sign;
    })
    .map((entry) => entry.row);
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
