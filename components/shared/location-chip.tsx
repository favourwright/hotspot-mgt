"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, MapPin } from "lucide-react";

import { Button } from "@/components/system/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/system/dropdown-menu";
import { LOCATION_COOKIE, LOCATION_COOKIE_MAX_AGE } from "@/lib/location-cookie";

interface LocationChipProps {
  name: string;
}

/**
 * The captive portal's location, under the brand header. Fixed: the router
 * said which location this is, and a voucher bought for any other one would
 * not work on the wifi the visitor is standing on.
 */
export function ConnectedLocationChip({ name }: LocationChipProps) {
  return (
    <span className="inline-flex items-center gap-2 rounded-full bg-raised px-3 py-1.5 text-sm font-medium">
      <span className="size-2 rounded-full bg-emerald-500" aria-hidden />
      Connected at {name}
    </span>
  );
}

interface LocationSwitcherProps extends LocationChipProps {
  /** The chosen location's link key, remembered for the next visit. */
  currentKey: string;
  /** Every selling location, and where choosing it goes. */
  options: Array<{ key: string; name: string; href: string }>;
}

/**
 * The storefront's location, under the brand header, as a dropdown. The
 * storefront can be opened anywhere, so the visitor may switch; each choice
 * is a link (`?location=`), and the one showing is remembered on this
 * tenant's host so the next visit skips the picker
 * (lib/selling-location.ts reads it back).
 */
export function LocationSwitcher({
  name,
  currentKey,
  options,
}: LocationSwitcherProps) {
  const router = useRouter();

  useEffect(() => {
    document.cookie =
      `${LOCATION_COOKIE}=${encodeURIComponent(currentKey)}; path=/; ` +
      `max-age=${LOCATION_COOKIE_MAX_AGE}; samesite=lax`;
  }, [currentKey]);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button tone="raised" scale="sm" />}>
        <MapPin className="size-3.5" />
        <span className="text-muted-foreground">Plans for</span>
        {name}
        <ChevronDown className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="center" className="min-w-48">
        {options.map((option) => (
          <DropdownMenuItem
            key={option.key}
            disabled={option.key === currentKey}
            onClick={() => router.push(option.href)}
          >
            <MapPin />
            {option.name}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
