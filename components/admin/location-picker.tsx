"use client"

/**
 * The two ways an admin page chooses a location, drawn the same so they read
 * as one control across the app.
 *
 * `LocationPicker` is for pages that work on one router at a time (plans,
 * hotspot users, generating codes): there is no "all", and every change is
 * remembered in the `admin-location` cookie so the next such page opens on
 * it (lib/admin-location.ts).
 *
 * `LocationFilter` is for pages that list records from the whole business
 * (transactions, vouchers, the failed queue, the codes list): it defaults to
 * "All locations", lives in the page's URL, and deliberately never reads or
 * writes the cookie. If it did, choosing a site on Users would quietly open
 * Transactions filtered to it later, and its totals would look wrong.
 * It renders nothing for a business with one location.
 */

import { ChevronDown, MapPin } from "lucide-react"
import { Button } from "@/components/system/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/system/dropdown-menu"
import { rememberAdminLocation } from "@/lib/location-cookie"
import { cn } from "@/lib/utils"

export interface LocationOption {
  id: string
  name: string
}

/** The radio value standing for "every location"; never a real id. */
const ALL = "__all__"

export function LocationPicker({
  locations,
  value,
  onChange,
}: {
  locations: ReadonlyArray<LocationOption>
  value: string | null
  onChange: (locationId: string) => void
}) {
  return (
    <LocationMenu
      locations={locations}
      value={value ?? ""}
      label={locations.find((l) => l.id === value)?.name ?? "Select location"}
      triggerClassName="w-[200px]"
      onSelect={(id) => {
        if (!id || id === ALL) return
        rememberAdminLocation(id)
        onChange(id)
      }}
    />
  )
}

export function LocationFilter({
  locations,
  value,
  onChange,
  className,
}: {
  locations: ReadonlyArray<LocationOption>
  /** Null for every location. */
  value: string | null
  onChange: (locationId: string | null) => void
  className?: string
}) {
  if (locations.length < 2) return null
  return (
    <LocationMenu
      locations={locations}
      value={value ?? ALL}
      label={locations.find((l) => l.id === value)?.name ?? "All locations"}
      scale="sm"
      icon
      triggerClassName={cn("w-44", className)}
      withAll
      onSelect={(id) => onChange(!id || id === ALL ? null : id)}
    />
  )
}

/**
 * A `?location=` value, kept only while it names one of the tenant's
 * locations: a stale link to a deleted site opens on every location rather
 * than on an empty list that cannot be explained. Dropped as well when there
 * is only one location, where LocationFilter draws nothing and a filter
 * nobody can see or clear would still say "matching the current filter".
 */
export function locationFromParam(
  locations: ReadonlyArray<LocationOption>,
  raw: string | null
): string | null {
  if (locations.length < 2) return null
  return raw && locations.some((l) => l.id === raw) ? raw : null
}

function LocationMenu({
  locations,
  value,
  label,
  onSelect,
  triggerClassName,
  scale,
  icon = false,
  withAll = false,
}: {
  locations: ReadonlyArray<LocationOption>
  value: string
  label: string
  onSelect: (value: string) => void
  triggerClassName?: string
  scale?: "sm"
  icon?: boolean
  withAll?: boolean
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button tone="raised" scale={scale} />}
        className={cn("shrink-0 justify-between", triggerClassName)}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {icon && <MapPin className="shrink-0 text-muted-foreground" />}
          <span className="truncate">{label}</span>
        </span>
        <ChevronDown />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuRadioGroup value={value} onValueChange={(v) => onSelect(String(v ?? ""))}>
          {withAll && (
            <>
              <DropdownMenuRadioItem value={ALL}>All locations</DropdownMenuRadioItem>
              <DropdownMenuSeparator />
            </>
          )}
          {locations.map((location) => (
            <DropdownMenuRadioItem key={location.id} value={location.id}>
              {location.name}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
