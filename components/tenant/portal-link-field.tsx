"use client";

import { useState } from "react";
import { ChevronDown, MapPin } from "lucide-react";

import { Button } from "@/components/system/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/system/dropdown-menu";
import { CopyButton } from "@/components/shared/copy-button";

const ALL = "";

interface PortalLinkFieldProps {
  /** The tenant's own link, which asks a customer to pick a location. */
  url: string;
  /** Selling locations by link key; the picker shows only past one. */
  locations: Array<{ key: string; name: string }>;
}

/**
 * The settings page's "Portal URL", with a location picker for a tenant
 * selling at several: "All locations" (the default) is the link as it has
 * always been, and a location gives its `?location=` link, which opens
 * straight on that location's plans (lib/selling-location.ts). The picker
 * is the storefront's LocationSwitcher trigger, so it reads as the same
 * control.
 */
export function PortalLinkField({ url, locations }: PortalLinkFieldProps) {
  const [key, setKey] = useState(ALL);
  const chosen = locations.find((l) => l.key === key) ?? null;
  const link = chosen ? `${url}?location=${encodeURIComponent(chosen.key)}` : url;
  const several = locations.length > 1;

  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">Portal URL</p>
        {several && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button tone="raised" scale="sm" />}
              aria-label={`Link for: ${chosen?.name ?? "All locations"}`}
            >
              <MapPin className="size-3.5" />
              <span className="max-w-40 truncate">{chosen?.name ?? "All locations"}</span>
              <ChevronDown className="size-3.5" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-48">
              <DropdownMenuRadioGroup value={key} onValueChange={(value) => setKey(value ?? ALL)}>
                <DropdownMenuRadioItem value={ALL}>All locations</DropdownMenuRadioItem>
                <DropdownMenuSeparator />
                {locations.map((l) => (
                  <DropdownMenuRadioItem key={l.key} value={l.key}>
                    {l.name}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      <div className="mt-1 flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate font-mono text-sm font-medium">{link}</code>
        <CopyButton value={link} />
      </div>
      {several && (
        <p className="text-xs text-muted-foreground">
          {chosen ? `Opens on ${chosen.name}'s plans.` : "Customers pick their location first."}
        </p>
      )}
    </div>
  );
}
