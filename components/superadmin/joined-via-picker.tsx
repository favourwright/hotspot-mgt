"use client";

import { useEffect, useState } from "react";

import type { JoinedViaOption } from "@/lib/platform-users";
import { apiClient } from "@/lib/api-client";
import { SearchFilter } from "@/components/system/search-filter";

async function fetchBusinesses(params: { q?: string; id?: string }): Promise<JoinedViaOption[]> {
  const response = await apiClient.get("/api/superadmin/businesses", { params });
  return (response as unknown as { data: { businesses: JoinedViaOption[] } }).data.businesses;
}

/**
 * The "joined via" filter on /superadmin/users: a `SearchFilter` over
 * /api/superadmin/businesses, the most-signups businesses before anything is
 * typed. Holds the one thing the shared filter cannot: naming a business
 * that arrived by id in a `?via=` link.
 */
export function JoinedViaPicker({ value, onChange }: { value: string | null; onChange: (id: string | null) => void }) {
  // The last business we know by name. Shown only while it is the one
  // `value` names, so clearing the filter from outside clears the pill.
  const [known, setKnown] = useState<JoinedViaOption | null>(null);
  // The id whose lookup came back with nothing.
  const [unnamed, setUnnamed] = useState<string | null>(null);
  const selected = value && known?.id === value ? known : null;

  useEffect(() => {
    if (!value || known?.id === value) return;
    let cancelled = false;
    fetchBusinesses({ id: value })
      .then((found) => {
        if (cancelled) return;
        if (found[0]) setKnown(found[0]);
        else setUnnamed(value);
      })
      .catch(() => {
        if (!cancelled) setUnnamed(value);
      });
    return () => {
      cancelled = true;
    };
  }, [value, known?.id]);

  return (
    <SearchFilter<JoinedViaOption>
      allLabel="Joined anywhere"
      placeholder="Search businesses"
      emptyText="No business matches that."
      selected={selected}
      selectedLabel={(b) => `Via ${b.name}`}
      naming={Boolean(value) && !selected && unnamed !== value}
      label={value && !selected && unnamed === value ? "Unknown business" : undefined}
      load={(q) => fetchBusinesses({ q: q || undefined })}
      itemKey={(b) => b.id}
      itemLabel={(b) => b.name}
      renderItem={(b) => (
        <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
          <span className="truncate">{b.name}</span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {b.signups.toLocaleString()} {b.signups === 1 ? "signup" : "signups"}
          </span>
        </span>
      )}
      onSelect={(b) => {
        if (b) setKnown(b);
        onChange(b?.id ?? null);
      }}
    />
  );
}
