"use client";

import { useCallback, useState } from "react";
import { useSearchParams } from "next/navigation";

import {
  directionOf,
  formatSort,
  parseSort,
  toggleSort,
  type SortColumns,
  type SortDirection,
  type SortState,
} from "@/lib/table-sort";

/**
 * A table's header sort, started from `?sort=` (lib/table-sort.ts).
 *
 *   const sort = useTableSort(COLUMNS, null)
 *   <SortHead label="Expires" direction={sort.direction("expires")} onSort={() => sort.press("expires")} />
 *   params.set("sort", sort.param) // in the page's own URL effect, when not null
 *
 * The page writes `param` into the URL alongside its other filters, in the
 * effect it already has for them, so there is one `replaceState` per page.
 */
export interface TableSort<K extends string> {
  state: SortState<K> | null;
  press: (column: K) => void;
  direction: (column: K) => SortDirection | null;
  /** For `?sort=`; null for the default. */
  param: string | null;
}

export function useTableSort<K extends string>(
  columns: SortColumns<K>,
  fallback: SortState<K> | null
): TableSort<K> {
  const searchParams = useSearchParams();
  const [state, setState] = useState(() => parseSort(searchParams.get("sort"), columns, fallback));
  const press = useCallback((column: K) => setState((s) => toggleSort(s, column, columns)), [columns]);
  return {
    state,
    press,
    direction: (column: K) => directionOf(state, column),
    param: formatSort(state, columns, fallback),
  };
}
