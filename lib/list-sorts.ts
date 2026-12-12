/**
 * The header sorts of the paged lists, in one module with no server
 * imports, so a page and its API route read the same declaration
 * (lib/table-sort.ts for the rules, lib/sorted-page.ts for the queries).
 * Each column starts in the direction a first press gives it.
 */

import type { SortColumns, SortState } from "@/lib/table-sort";

/** Transactions: Date and Amount. */
export const TRANSACTION_SORTS = { date: "desc", amount: "desc" } as const satisfies SortColumns<"date" | "amount">;
export type TransactionSort = SortState<keyof typeof TRANSACTION_SORTS>;
export const DEFAULT_TRANSACTION_SORT: TransactionSort = { column: "date", direction: "desc" };

/** The failed queue: Date, Retries and Last retry; the most first. */
export const FAILED_VOUCHER_SORTS = { date: "desc", retries: "desc", "last-retry": "desc" } as const satisfies SortColumns<
  "date" | "retries" | "last-retry"
>;
export type FailedVoucherSort = SortState<keyof typeof FAILED_VOUCHER_SORTS>;
export const DEFAULT_FAILED_VOUCHER_SORT: FailedVoucherSort = { column: "date", direction: "desc" };
