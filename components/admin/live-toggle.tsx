"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/system/button";
import { RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";

const STORAGE_KEY = "hotspot:live-updates";

/**
 * Subscribers for same-tab writes. The `storage` event only fires in *other*
 * tabs, so a write here has to notify this tab's readers itself.
 */
const listeners = new Set<() => void>();

/**
 * Last value we tried to write, used as the snapshot when storage is
 * unreadable (private windows throw). Without it the toggle would appear
 * stuck for the whole session there.
 */
let fallback: string | null = null;

function subscribe(onStoreChange: () => void) {
  listeners.add(onStoreChange);
  window.addEventListener("storage", onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
    window.removeEventListener("storage", onStoreChange);
  };
}

function getSnapshot(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return fallback;
  }
}

// Nothing is stored on the server, so the first render matches the markup
// React hydrates and the stored value is picked up right after.
function getServerSnapshot(): string | null {
  return null;
}

/**
 * Remembers the choice per viewer. Someone who turns polling off does not
 * want it back on every time they switch tabs or come back tomorrow.
 * Read through useSyncExternalStore so the stored value arrives without a
 * setState-in-effect cascade, and so a change in one tab reaches the others.
 */
export function useLivePreference(defaultValue: boolean) {
  const stored = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const live = stored === null ? defaultValue : stored === "true";

  const update = useCallback((next: boolean) => {
    fallback = String(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, fallback);
    } catch {
      // Ignore - `fallback` still carries the toggle for this session.
    }
    for (const listener of listeners) listener();
  }, []);

  return [live, update] as const;
}

type LiveState = "polling" | "paused-hidden" | "off" | "failing";

interface LiveToggleProps {
  live: boolean;
  onChange: (live: boolean) => void;
  state: LiveState;
  lastUpdated: string | null;
  isFetching: boolean;
  onRefresh: () => void;
}

const DOT_TONE: Record<LiveState, string> = {
  polling: "bg-foreground",
  "paused-hidden": "bg-amber-500",
  failing: "bg-red-500",
  off: "bg-muted-foreground/40",
};

// Short, because they share one pill with the time and two controls. The
// long form of each is in TITLE, on hover and for screen readers.
const LABEL: Record<LiveState, string> = {
  polling: "Live",
  "paused-hidden": "Paused",
  failing: "No response",
  off: "Off",
};

const TITLE: Record<LiveState, string> = {
  polling: "Live updates from the router",
  "paused-hidden": "Paused while this tab is in the background",
  failing: "The router is not responding",
  off: "Live updates are off",
};

function relativeTime(iso: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

/**
 * One pill: what the router poll is doing and when it last answered, the
 * switch that turns it on and off, and refresh. It reports what is
 * actually happening, not what the switch is set to - a "Live" dot while
 * the tab is backgrounded or the router is dead would be worse than no dot.
 *
 * It used to be four loose pieces across the row (time, Refresh button,
 * dot and label, switch). Grouped, it reads as one thing about one table.
 */
export function LiveToggle({
  live,
  onChange,
  state,
  lastUpdated,
  isFetching,
  onRefresh,
}: LiveToggleProps) {
  // Re-render on a timer so "2m ago" keeps up even while polling is off.
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 15_000);
    return () => clearInterval(id);
  }, []);

  const failing = state === "failing";

  return (
    <div className="inline-flex h-9 w-fit items-center gap-2.5 rounded-full bg-raised pr-1 pl-3.5 text-sm">
      <label
        className="flex cursor-pointer items-center gap-2.5"
        title={TITLE[state]}
      >
        <span className="flex items-center gap-2" aria-live="polite">
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-full",
              state === "polling" && "motion-safe:animate-pulse",
              DOT_TONE[state]
            )}
          />
          <SmoothWidth>
            {/* Keyed on the text so a change fades in rather than snapping;
                the width around it glides (SmoothWidth). */}
            <span
              key={LABEL[state]}
              className="font-medium motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-300"
            >
              {LABEL[state]}
            </span>
            {/* When failing, the last answer's age would read as part of the
                error ("No response 2m"), so it is left to the title. */}
            {lastUpdated && !failing && (
              <TimeAgo iso={lastUpdated} />
            )}
          </SmoothWidth>
        </span>
        <Switch
          size="sm"
          checked={live}
          onCheckedChange={onChange}
          aria-label="Live updates"
        />
      </label>

      <span aria-hidden className="h-4 w-px bg-border" />

      <Button
        tone="ghost"
        scale="icon-sm"
        className="size-7 rounded-full"
        onClick={onRefresh}
        disabled={isFetching}
        aria-label={failing ? "Retry" : "Refresh now"}
        title={failing ? "Retry" : "Refresh now"}
      >
        <RefreshCw className={cn("size-3.5", isFetching && "motion-safe:animate-spin")} />
      </Button>
    </div>
  );
}

/**
 * Lets the status text change length without the pill jumping: the width
 * follows the text's natural width with a short transition, so the switch
 * and refresh beside it slide instead of snapping.
 *
 * Measured rather than `transition: width` on `auto`, which only Chromium
 * can animate (`interpolate-size`). Unset until measured, so the server
 * render and the first client paint are the plain inline layout.
 */
function SmoothWidth({ children }: { children: React.ReactNode }) {
  const innerRef = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState<number | null>(null);

  useLayoutEffect(() => {
    const inner = innerRef.current;
    if (!inner) return;
    const observer = new ResizeObserver(() => {
      setWidth(inner.getBoundingClientRect().width);
    });
    observer.observe(inner);
    return () => observer.disconnect();
  }, []);

  return (
    <span
      className="inline-flex overflow-hidden motion-safe:transition-[width] motion-safe:duration-300 motion-safe:ease-out"
      style={width === null ? undefined : { width }}
    >
      <span ref={innerRef} className="flex shrink-0 items-center gap-2 whitespace-nowrap">
        {children}
      </span>
    </span>
  );
}

/** The age, fading between values so "just now" to "10s ago" reads as one change. */
function TimeAgo({ iso }: { iso: string }) {
  const text = relativeTime(iso);
  return (
    <span
      key={text}
      className="text-muted-foreground tabular-nums motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-300"
    >
      {text}
    </span>
  );
}
