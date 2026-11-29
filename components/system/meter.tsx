import { TriangleAlert } from "lucide-react"

import { cn } from "@/lib/utils"

interface MeterProps {
  label: string
  /** Consumed amount, in the same unit as `total`. */
  used: number
  /**
   * The allowance. null or 0 means unlimited (a router's data cap of 0 is no
   * cap): then there is no ratio, and `MeterOpenTrack` stands in for the bar.
   */
  total: number | null
  /** Renders a raw number as text, e.g. bytes -> "4.2 GB". */
  format: (value: number) => string
  /** Fraction at which the fill switches to the danger step. */
  criticalAt?: number
  className?: string
}

/**
 * The bar alone: every ratio-against-a-limit bar in the app draws through
 * this, so they share one hue, one track and one shape. `Meter` below wraps
 * it with a label and a percentage; the plan usage panel uses it bare.
 *
 * The track is the fill hue at low alpha - a lighter step of the same ramp -
 * so the bar reads as one object in both themes rather than a coloured bar
 * sitting in a grey slot. `critical` switches the hue; the caller must also
 * say so in words, since colour alone does not survive colourblindness,
 * greyscale or forced-colors mode.
 */
export function MeterBar({
  ratio,
  critical = false,
  className,
  ...aria
}: {
  /** 0 to 1; clamped. */
  ratio: number
  critical?: boolean
  className?: string
  role?: "progressbar" | "meter"
  "aria-label": string
  "aria-valuenow": number
  "aria-valuemin"?: number
  "aria-valuemax": number
}) {
  const clamped = Math.min(Math.max(ratio, 0), 1)
  const hue = critical ? "var(--destructive)" : "var(--chart-4)"
  return (
    <div
      // 8px track: thin marks. The fill keeps a square baseline edge and a
      // 4px rounded data-end.
      className={cn("h-2 w-full overflow-hidden rounded-[4px]", className)}
      style={{ background: `color-mix(in oklch, ${hue} 16%, transparent)` }}
      role={aria.role ?? "progressbar"}
      aria-valuenow={aria["aria-valuenow"]}
      aria-valuemin={aria["aria-valuemin"] ?? 0}
      aria-valuemax={aria["aria-valuemax"]}
      aria-label={aria["aria-label"]}
    >
      <div
        className="h-full rounded-r-[4px]"
        style={{
          background: hue,
          // A non-zero amount should never render as nothing.
          width: clamped > 0 ? `max(${clamped * 100}%, 2px)` : 0,
        }}
      />
    </div>
  )
}

/**
 * What stands in the bar's place when there is no limit: a dashed rule in
 * the bar's hue, the same height as `MeterBar`.
 *
 * Not an empty track: with nothing to divide by there is no ratio, and an
 * empty bar beside a count of 37 would read as "none used". Not a gap
 * either: in a row of meters the unlimited one would sit out of line with
 * its neighbours. A line with no end says "no ceiling" by its shape.
 * Decorative only; the figure beside it says "Unlimited" in words.
 */
export function MeterOpenTrack({ className }: { className?: string }) {
  return (
    <div className={cn("flex h-2 items-center", className)} aria-hidden>
      <div
        className="w-full border-t-2 border-dashed"
        style={{ borderColor: "color-mix(in oklch, var(--chart-4) 35%, transparent)" }}
      />
    </div>
  )
}

/**
 * A single ratio against a limit.
 *
 * Deliberately a meter and not a chart: one value against one limit is the
 * case a two-slice pie is always the wrong answer to. The track is the fill
 * hue at low alpha - a lighter step of the same ramp - so the bar reads as
 * one object in both themes rather than a coloured bar sitting in a grey
 * slot.
 *
 * Severity is carried by the fill, but never by colour alone: past the
 * critical threshold an icon and the words appear beside it, so the state
 * survives colourblindness, greyscale printing and forced-colors mode.
 */
export function Meter({
  label,
  used,
  total,
  format,
  criticalAt = 0.9,
  className,
}: MeterProps) {
  const unlimited = !total || total <= 0
  const ratio = unlimited ? 0 : Math.min(used / total, 1)
  const critical = !unlimited && ratio >= criticalAt
  const percent = Math.round(ratio * 100)

  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm text-muted-foreground">{label}</span>
        <span className="text-sm">
          {format(used)}
          <span className="text-muted-foreground">
            {unlimited ? " · Unlimited" : ` of ${format(total)}`}
          </span>
        </span>
      </div>

      {/* The same treatment as an unlimited plan limit on the usage panel:
          the dashed line keeps the bar's place, and the figure above says
          "Unlimited" in words, so there is no "No limit set" line. */}
      {unlimited ? (
        <MeterOpenTrack />
      ) : (
        <>
          <MeterBar
            ratio={ratio}
            critical={critical}
            aria-valuenow={percent}
            aria-valuemax={100}
            aria-label={`${label}: ${percent}% used`}
          />

          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {percent}% used
            </span>
            {critical && (
              <span className="inline-flex items-center gap-1 text-xs text-destructive">
                <TriangleAlert className="size-3 shrink-0" />
                Almost used up
              </span>
            )}
          </div>
        </>
      )}
    </div>
  )
}
