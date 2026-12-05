"use client";

import { useEffect } from "react";
import { ChevronDown, MapPin } from "lucide-react";

import { Button } from "@/components/system/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/system/dropdown-menu";
import { LOCATION_COOKIE, LOCATION_COOKIE_MAX_AGE } from "@/lib/location-cookie";

/**
 * The captive portal's location, under the brand header: a pin and the
 * name. Fixed: the router said which location this is, and a voucher bought
 * for any other one would not work on the wifi the visitor is standing on.
 *
 * The storefront's LocationSwitcher without its arrow (same pin, raised
 * pill at Button's `sm` size), so the two read as one element, one fixed
 * and one switchable. No status dot: customer pages mark things with an
 * icon, and the app's one dot (the admin live toggle) means "refreshing".
 */
export function ConnectedLocationChip({ name }: { name: string }) {
  return (
    <span
      className="inline-flex h-9 items-center gap-1.5 rounded-full bg-raised px-4 text-sm font-medium"
      aria-label={`Connected at ${name}`}
    >
      <MapPin className="size-3.5" aria-hidden />
      {name}
    </span>
  );
}

interface LocationSwitcherProps {
  name: string;
  /** The chosen location's link key, remembered for the next visit. */
  currentKey: string;
  /** Every selling location, and where choosing it goes. */
  options: Array<{ key: string; name: string; href: string }>;
  /** Navigates; the caller owns the transition so it can show it pending. */
  onSelect: (href: string) => void;
}

/**
 * The storefront's location: a pin, the name, and a menu of the others
 * with the current one ticked (the same radio items as the admin plans
 * page's location picker). Each choice is a link (`?location=`), and the
 * one showing is remembered on this tenant's host so the next visit skips
 * the location step (lib/selling-location.ts reads it back).
 */
export function LocationSwitcher({ name, currentKey, options, onSelect }: LocationSwitcherProps) {
  useEffect(() => {
    document.cookie =
      `${LOCATION_COOKIE}=${encodeURIComponent(currentKey)}; path=/; ` +
      `max-age=${LOCATION_COOKIE_MAX_AGE}; samesite=lax`;
  }, [currentKey]);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button tone="raised" scale="sm" />} aria-label={`Location: ${name}`}>
        <MapPin className="size-3.5" />
        {name}
        <ChevronDown className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-48">
        <DropdownMenuRadioGroup
          value={currentKey}
          onValueChange={(key) => {
            const option = options.find((o) => o.key === key);
            if (option && key !== currentKey) onSelect(option.href);
          }}
        >
          {options.map((option) => (
            <DropdownMenuRadioItem key={option.key} value={option.key}>
              {option.name}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
