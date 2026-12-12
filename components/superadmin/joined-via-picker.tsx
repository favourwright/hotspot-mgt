"use client";

import { useEffect, useRef, useState } from "react";
import { Combobox as ComboboxPrimitive } from "@base-ui/react";
import { ChevronDown, Loader2 } from "lucide-react";

import type { JoinedViaOption } from "@/lib/platform-users";
import { apiClient } from "@/lib/api-client";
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

/** Stands for "no business": the first item while nothing is typed. */
const ANYWHERE: JoinedViaOption = { id: "", name: "Joined anywhere", slug: "", signups: 0 };

/**
 * The "joined via" filter: a pill like the list's other filters, opening a
 * search over businesses. Searchable because the list grows with every
 * business that signs up; searched on the server (/api/superadmin/businesses)
 * so the page never loads them all. Before anything is typed it offers the
 * businesses with the most signups.
 *
 * Built on `ui/combobox`, as the bank picker in onboarding is. Base UI's own
 * filtering is off (`filter={null}`): the server has already filtered.
 */
export function JoinedViaPicker({ value, onChange }: { value: string | null; onChange: (id: string | null) => void }) {
  // The last business we know by name. Shown only while it is the one
  // `value` names, so clearing the filter from outside clears the pill.
  const [known, setKnown] = useState<JoinedViaOption | null>(null);
  const selected = value && known?.id === value ? known : null;
  // The id whose lookup came back with nothing, so the pill stops saying
  // "Loading..." for a business that does not exist or could not be read.
  const [unnamed, setUnnamed] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [items, setItems] = useState<JoinedViaOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const requestId = useRef(0);

  // A `?via=` from a link names a business by id only: fetch that one, so
  // the pill can say which, even when it is not among the defaults.
  useEffect(() => {
    if (!value || known?.id === value) return;
    let cancelled = false;
    apiClient
      .get("/api/superadmin/businesses", { params: { id: value } })
      .then((response) => {
        const { data } = response as unknown as { data: { businesses: JoinedViaOption[] } };
        if (cancelled) return;
        if (data.businesses[0]) setKnown(data.businesses[0]);
        else setUnnamed(value);
      })
      .catch(() => {
        if (!cancelled) setUnnamed(value);
      });
    return () => {
      cancelled = true;
    };
  }, [value, known?.id]);

  // Searches while open, after a pause in typing.
  useEffect(() => {
    if (!open) return;
    const id = ++requestId.current;
    const timer = setTimeout(async () => {
      setLoading(true);
      setFailed(false);
      try {
        const response = await apiClient.get("/api/superadmin/businesses", {
          params: { q: input.trim() || undefined },
        });
        const { data } = response as unknown as { data: { businesses: JoinedViaOption[] } };
        if (id === requestId.current) setItems(data.businesses);
      } catch {
        if (id === requestId.current) setFailed(true);
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    }, input ? 250 : 0);
    return () => clearTimeout(timer);
  }, [open, input]);

  const shown = input.trim() ? items : [ANYWHERE, ...items];
  // A `?via=` whose business is still being looked up: say so rather than
  // show "Joined anywhere", which would be wrong for that moment.
  const naming = Boolean(value) && !selected && unnamed !== value;

  return (
    <Combobox
      items={shown}
      filter={null}
      value={selected ?? ANYWHERE}
      onValueChange={(next: JoinedViaOption | null) => {
        const pick = next && next.id ? next : null;
        if (pick) setKnown(pick);
        onChange(pick?.id ?? null);
      }}
      itemToStringLabel={(item: JoinedViaOption) => item.name}
      isItemEqualToValue={(a: JoinedViaOption, b: JoinedViaOption) => a.id === b.id}
      inputValue={input}
      onInputValueChange={setInput}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setInput("");
      }}
    >
      <ComboboxPrimitive.Trigger
        render={<Button tone="raised" scale="sm" />}
        className="w-48 shrink-0 justify-between"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {naming && <Loader2 className="size-4 shrink-0 animate-spin" />}
          <span className="truncate">
            {selected
              ? `Via ${selected.name}`
              : naming
                ? "Loading..."
                : value
                  ? "Unknown business"
                  : "Joined anywhere"}
          </span>
        </span>
        <ChevronDown />
      </ComboboxPrimitive.Trigger>
      <ComboboxContent align="end" className="w-72">
        <ComboboxInput placeholder="Search businesses" showTrigger={false}>
          {loading && (
            <InputGroupAddon align="inline-end">
              <Loader2 className="size-4 animate-spin text-muted-foreground" aria-label="Searching" />
            </InputGroupAddon>
          )}
        </ComboboxInput>
        <ComboboxEmpty>
          {loading ? "Searching..." : failed ? "Couldn't load businesses. Try again." : "No business matches that."}
        </ComboboxEmpty>
        {/* The last results stay, dimmed, while the next ones load: no
            flash of an empty list on every keystroke. */}
        <ComboboxList className={cn("transition-opacity duration-200", loading && "opacity-60")}>
          {(item: JoinedViaOption) => (
            <ComboboxItem key={item.id || "anywhere"} value={item}>
              <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
                <span className="truncate">{item.name}</span>
                {item.id && (
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {item.signups.toLocaleString()} {item.signups === 1 ? "signup" : "signups"}
                  </span>
                )}
              </span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}
