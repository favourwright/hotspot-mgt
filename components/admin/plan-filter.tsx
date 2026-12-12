"use client"

import { useEffect, useState } from "react"

import type { SoldPlan } from "@/lib/transactions"
import { apiClient } from "@/lib/api-client"
import { SearchFilter } from "@/components/system/search-filter"

async function fetchPlans(params: { q?: string; location?: string; id?: string }): Promise<SoldPlan[]> {
  const response = (await apiClient.get("/api/admin/transactions/plans", { params })) as unknown as {
    data: SoldPlan[]
  }
  return response.data
}

/**
 * The plan filter on Transactions: a `SearchFilter` over the plans that
 * have sales (/api/admin/transactions/plans), most sold first, deleted
 * plans included under the last name they had. Loads when opened, so the
 * page itself reads nothing for it. Names a plan that arrived by id in a
 * `?plan=` link, as the "joined via" filter does.
 */
export function PlanFilter({
  value,
  locationId,
  locationNames,
  onChange,
}: {
  value: string | null
  /** The page's location filter: only that location's plans. */
  locationId: string | null
  /** Shown under each plan while the list mixes locations; null otherwise. */
  locationNames: Map<string, string> | null
  onChange: (planId: string | null) => void
}) {
  // The last plan we know by name, shown only while it is the one `value`
  // names, so clearing the filter from outside clears the pill.
  const [known, setKnown] = useState<SoldPlan | null>(null)
  const [unnamed, setUnnamed] = useState<string | null>(null)
  const selected = value && known?.id === value ? known : null

  useEffect(() => {
    if (!value || known?.id === value) return
    let cancelled = false
    fetchPlans({ id: value })
      .then((found) => {
        if (cancelled) return
        if (found[0]) setKnown(found[0])
        else setUnnamed(value)
      })
      .catch(() => {
        if (!cancelled) setUnnamed(value)
      })
    return () => {
      cancelled = true
    }
  }, [value, known?.id])

  return (
    <SearchFilter<SoldPlan>
      allLabel="All plans"
      placeholder="Search plans"
      emptyText="No plan with sales matches that."
      triggerClassName="w-40"
      contentClassName="w-72"
      selected={selected}
      selectedLabel={(p) => p.name}
      naming={Boolean(value) && !selected && unnamed !== value}
      label={value && !selected && unnamed === value ? "Unknown plan" : undefined}
      load={(q) => fetchPlans({ q: q || undefined, location: locationId || undefined })}
      loadKey={locationId ?? ""}
      itemKey={(p) => p.id}
      itemLabel={(p) => p.name}
      renderItem={(p) => (
        <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
          <span className="flex min-w-0 flex-col">
            <span className="truncate">{p.name}</span>
            {locationNames && (
              <span className="truncate text-xs text-muted-foreground">
                {locationNames.get(p.locationId) ?? "A removed location"}
              </span>
            )}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {p.sales.toLocaleString()} {p.sales === 1 ? "sale" : "sales"}
          </span>
        </span>
      )}
      onSelect={(p) => {
        if (p) setKnown(p)
        onChange(p?.id ?? null)
      }}
    />
  )
}
