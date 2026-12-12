"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Combobox as ComboboxPrimitive } from "@base-ui/react";
import { ChevronDown, Loader2 } from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/system/button";
import { InputGroupAddon } from "@/components/ui/input-group";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from "@/components/ui/combobox";

/**
 * A filter whose options grow without bound (businesses, batches): a pill
 * like every other filter, opening a search the server answers, so no page
 * ever loads every option. Use a plain dropdown for a fixed list.
 *
 *   <SearchFilter
 *     allLabel="All batches"
 *     selected={batch}
 *     selectedLabel={(b) => b.planName}
 *     load={(q) => fetchBatches(q)}
 *     itemKey={(b) => b.id}
 *     itemLabel={(b) => b.planName}
 *     onSelect={setBatch}
 *   />
 *
 * `load("")` is the default list, shown before anything is typed, under an
 * item for `allLabel` that clears the filter. It runs on open and, after a
 * pause, on each change of the search; `loadKey` reruns it when something
 * outside changes what it should return (a location filter). The previous
 * results stay, dimmed, while the next load, with a spinner in the box.
 *
 * The caller owns the selection, including naming one that arrived by id in
 * a link: `naming` shows a spinner in the pill meanwhile.
 *
 * Built on `ui/combobox`, as the onboarding bank picker is, with Base UI's
 * own filtering off: the server has already filtered.
 */
export function SearchFilter<T>({
  allLabel,
  placeholder = "Search",
  selected,
  selectedLabel,
  naming = false,
  label,
  load,
  loadKey,
  itemKey,
  itemLabel,
  renderItem,
  onSelect,
  emptyText = "Nothing matches that.",
  triggerClassName = "w-48",
  contentClassName = "w-72",
  disabled,
}: {
  allLabel: string;
  placeholder?: string;
  selected: T | null;
  /** What the pill says for the selection. */
  selectedLabel: (item: T) => string;
  /** The selection is known by id only and its name is on its way. */
  naming?: boolean;
  /** Overrides what the pill says, e.g. "Unknown business" for an id that names nothing. */
  label?: string;
  load: (query: string) => Promise<T[]>;
  /** Changes when `load` would return something different for the same query. */
  loadKey?: string;
  itemKey: (item: T) => string;
  itemLabel: (item: T) => string;
  /** The row in the list; `itemLabel` alone when omitted. */
  renderItem?: (item: T) => ReactNode;
  onSelect: (item: T | null) => void;
  emptyText?: string;
  triggerClassName?: string;
  contentClassName?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [items, setItems] = useState<T[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const requestId = useRef(0);
  // The latest `load`, so a caller's inline function does not rerun the
  // search on every render; `loadKey` is what says to rerun.
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });

  useEffect(() => {
    if (!open) return;
    const id = ++requestId.current;
    const timer = setTimeout(
      async () => {
        setLoading(true);
        setFailed(false);
        try {
          const found = await loadRef.current(input.trim());
          if (id === requestId.current) setItems(found);
        } catch {
          if (id === requestId.current) setFailed(true);
        } finally {
          if (id === requestId.current) setLoading(false);
        }
      },
      input ? 250 : 0
    );
    return () => clearTimeout(timer);
  }, [open, input, loadKey]);

  // Items are wrapped so "all" can sit in the same list as the real ones.
  type Entry = { key: string; item: T | null };
  const ALL: Entry = { key: "\u0000all", item: null };
  const entries: Entry[] = items.map((item) => ({ key: itemKey(item), item }));
  const shown = input.trim() ? entries : [ALL, ...entries];
  const current: Entry = selected ? { key: itemKey(selected), item: selected } : ALL;

  return (
    <Combobox
      items={shown}
      filter={null}
      value={current}
      onValueChange={(next: Entry | null) => onSelect(next?.item ?? null)}
      itemToStringLabel={(entry: Entry) => (entry.item ? itemLabel(entry.item) : allLabel)}
      isItemEqualToValue={(a: Entry, b: Entry) => a.key === b.key}
      inputValue={input}
      onInputValueChange={setInput}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setInput("");
      }}
      disabled={disabled}
    >
      <ComboboxPrimitive.Trigger
        render={<Button tone="raised" scale="sm" />}
        className={cn(triggerClassName, "shrink-0 justify-between")}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {naming && <Loader2 className="size-4 shrink-0 animate-spin" />}
          <span className="truncate">
            {label ?? (selected ? selectedLabel(selected) : naming ? "Loading..." : allLabel)}
          </span>
        </span>
        <ChevronDown />
      </ComboboxPrimitive.Trigger>
      <ComboboxContent align="end" className={contentClassName}>
        <ComboboxInput placeholder={placeholder} showTrigger={false}>
          {loading && (
            <InputGroupAddon align="inline-end">
              <Loader2 className="size-4 animate-spin text-muted-foreground" aria-label="Searching" />
            </InputGroupAddon>
          )}
        </ComboboxInput>
        <ComboboxEmpty>{loading ? "Searching..." : failed ? "Couldn't load these. Try again." : emptyText}</ComboboxEmpty>
        <ComboboxList className={cn("transition-opacity duration-200", loading && "opacity-60")}>
          {(entry: Entry) => (
            <ComboboxItem key={entry.key} value={entry}>
              {entry.item ? (renderItem ? renderItem(entry.item) : itemLabel(entry.item)) : allLabel}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}
