import { Link2 } from "lucide-react";

import { cn } from "@/lib/utils";

/**
 * A section title that links to its own section, so a click puts the
 * section's address in the bar, ready to share. The icon shows on hover and
 * keyboard focus only, so the title reads as a heading the rest of the time.
 */
export function AnchorTitle({
  id,
  children,
  className,
}: {
  id: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <a
      href={`#${id}`}
      className={cn(
        "group/anchor inline-flex items-center gap-2 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className
      )}
    >
      {children}
      <Link2
        aria-hidden
        className="size-4 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/anchor:opacity-100 group-focus-visible/anchor:opacity-100"
      />
    </a>
  );
}
