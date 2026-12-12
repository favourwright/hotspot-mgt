"use client";

import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";

import { cn } from "@/lib/utils";
import { TableHead } from "@/components/ui/table";

/**
 * A column header that sorts the table by its column: press to sort, press
 * again to reverse. The state lives on the column it describes, so which
 * column is sorted, and which way, is read where the eye already is, and
 * `aria-sort` says the same to a screen reader.
 *
 *   <SortHead label="Joined" direction={dir} onSort={toggle} />
 *
 * `direction` is null for a column the table is not sorted by; its icon
 * then only says the column can be sorted. The caller owns what a press
 * does, including which way a column starts (usually newest or most first).
 */
export function SortHead({
  label,
  direction,
  onSort,
  className,
}: {
  label: string;
  direction: "asc" | "desc" | null;
  onSort: () => void;
  className?: string;
}) {
  const Icon = direction === "asc" ? ArrowUp : direction === "desc" ? ArrowDown : ChevronsUpDown;
  return (
    <TableHead
      className={className}
      aria-sort={direction === "asc" ? "ascending" : direction === "desc" ? "descending" : "none"}
    >
      {/* Pulled left by its own padding, so the label lines up with the
          cells under it like any other header. */}
      <button
        type="button"
        onClick={onSort}
        className={cn(
          "-mx-2 inline-flex items-center gap-1 rounded-md px-2 py-1 transition-colors hover:bg-sunken hover:text-foreground focus-visible:bg-sunken focus-visible:text-foreground focus-visible:outline-none",
          direction && "text-foreground"
        )}
      >
        {label}
        <Icon className={cn("size-3.5 shrink-0", !direction && "opacity-50")} aria-hidden />
      </button>
    </TableHead>
  );
}
