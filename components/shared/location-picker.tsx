import { MapPin } from "lucide-react";

import {
  SurfaceCard,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/system/surface-card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { formatNaira } from "@/lib/utils";
import type { LocationChoice } from "@/lib/selling-location";

interface LocationPickerProps {
  /** Each selling location with where choosing it goes. */
  items: Array<LocationChoice & { href: string }>;
  /** Shown above the list, for a link that named a location not selling. */
  notice?: string | null;
}

/**
 * "Where are you connecting?": one card per location, before any plan.
 *
 * Used by the tenant's own link when it does not say which location, and by
 * the captive portal when a router has not yet been sent its key. Every
 * card is a plain link, so the choice survives as a URL (`?location=`)
 * that can be shared, bookmarked and printed as a QR code.
 *
 * See lib/selling-location.ts for why no page shows plans before this.
 */
export function LocationPicker({ items, notice }: LocationPickerProps) {
  return (
    <div className="space-y-3">
      {notice && (
        <Alert>
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}

      {items.map((item) => (
        <SurfaceCard
          key={item.id}
          action={{ label: `Plans at ${item.name}`, href: item.href }}
        >
          <SurfaceCardHeader>
            <div className="flex items-center gap-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-full bg-sunken">
                <MapPin className="size-4" />
              </span>
              <div className="min-w-0">
                <SurfaceCardTitle className="text-base">{item.name}</SurfaceCardTitle>
                <SurfaceCardDescription>{describe(item)}</SurfaceCardDescription>
              </div>
            </div>
          </SurfaceCardHeader>
        </SurfaceCard>
      ))}

      <p className="pt-1 text-center text-sm text-muted-foreground">
        A plan only works on the wifi of the location it&apos;s bought for.
      </p>
    </div>
  );
}

function describe(item: LocationChoice): string {
  return item.planCount === 1
    ? `1 plan, ${formatNaira(item.fromPrice)}`
    : `${item.planCount} plans, from ${formatNaira(item.fromPrice)}`;
}
