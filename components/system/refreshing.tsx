import { cn } from "@/lib/utils";

/**
 * What is on screen, held while its replacement loads: dimmed, not
 * pressable, and `aria-busy`, then swapped in place when the new data
 * arrives. For a filter, a sort or a page turn, where blanking to skeleton
 * rows would read as the page loading from scratch and make the table jump.
 * The same treatment `TrendCard`'s `refreshing` gives a chart.
 *
 * Skeletons stay for the one case with nothing to hold: the very first
 * load, before there is any data at all.
 */
export function Refreshing({
  busy,
  className,
  ...props
}: React.ComponentProps<"div"> & { busy: boolean }) {
  return (
    <div
      aria-busy={busy}
      className={cn("transition-opacity duration-200", busy && "pointer-events-none opacity-60", className)}
      {...props}
    />
  );
}
