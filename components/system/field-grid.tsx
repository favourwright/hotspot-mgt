import { cn } from "@/lib/utils";

/**
 * An entity's details: label above value, in a two-column grid.
 *
 * The earlier label-left / value-right rows forced long values (emails,
 * references, MAC addresses) to wrap against a ragged right edge and made
 * a panel much taller than it needed to be. Stacked pairs put every value
 * on a common left edge, so the panel scans down one line instead of
 * zig-zagging. First drawn for the hotspot user dialog.
 *
 *   <FieldGrid>
 *     <Field label="Plan">Weekly</Field>
 *     <Field label="Comment" wide>...</Field>
 *   </FieldGrid>
 */
export function FieldGrid({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("grid grid-cols-2 gap-x-4 gap-y-3", className)} {...props} />;
}

export function Field({
  label,
  children,
  wide,
}: {
  label: string;
  children: React.ReactNode;
  /** Takes the whole row, for a value too long to share it. */
  wide?: boolean;
}) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-0.5", wide && "col-span-2")}>
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="min-w-0 text-sm break-words">{children}</span>
    </div>
  );
}
