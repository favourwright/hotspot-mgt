"use client"

import { Check } from "lucide-react"
import type { OrderSaveStatus as Status } from "@/hooks/use-order-save"

/**
 * "Saving order..." then "Order saved" with an Undo, beside the heading of a
 * table that can be reordered. Says nothing while idle. Announced politely,
 * so a keyboard user moving rows hears it land.
 */
export function OrderSaveStatus({
  status,
  onUndo,
}: {
  status: Status
  onUndo: () => void
}) {
  return (
    <div aria-live="polite" className="flex min-h-8 items-center">
      {status === "saving" && (
        <span className="inline-flex h-8 items-center rounded-full bg-muted px-3 text-sm text-muted-foreground">
          Saving order...
        </span>
      )}
      {status === "saved" && (
        <span className="inline-flex h-8 items-center gap-2 rounded-full bg-primary/8 pr-1 pl-3 text-sm text-primary">
          <Check className="size-3.5" strokeWidth={2.25} aria-hidden />
          Order saved
          <button
            type="button"
            onClick={onUndo}
            className="h-6 rounded-full bg-card px-2.5 text-xs font-medium text-primary outline-none hover:bg-card/80 focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            Undo
          </button>
        </span>
      )}
    </div>
  )
}
