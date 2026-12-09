"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { RefreshCw, RefreshCwOff, Timer, WifiOff } from "lucide-react";

import { Button } from "@/components/system/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/system/dropdown-menu";
import { useConnection } from "@/hooks/use-connection";
import { cn } from "@/lib/utils";

/** How often a visible page re-reads what it shows. */
const INTERVAL_MS = 60 * 1000;
/** Returning to the tab refreshes only if the last refresh is older than this. */
const FOCUS_MIN_AGE_MS = 15 * 1000;
/** Long enough for the spin to read as "checked", short enough not to linger. */
const MIN_SPIN_MS = 700;
/** Per browser, not per account: it is a preference about this screen. */
const PAUSED_KEY = "live-refresh:paused";

/**
 * Keeps a signed-in dashboard current without a reload, and shows that it does.
 *
 * Server-rendered pages (both dashboards, reports, the superadmin figures)
 * read live, but only when they render; TanStack's refetch on focus never
 * reaches them. This re-renders them with `router.refresh()`, which merges
 * the new server payload in place and keeps client state and scroll, and
 * refetches whichever client queries are already stale.
 *
 * It never reads a router, not even on "Refresh now". Queries tagged
 * `meta: { router: true }` belong to the panel that shows them, which has
 * its own Live switch and Refresh (`components/admin/live-toggle.tsx`) and
 * its own cadence and backoff. Two scopes on purpose: database reads are
 * cheap and should always be fresh, router reads load a customer's device
 * and are opt-in per panel. Pausing one never pauses the other.
 *
 * Triggers: every minute while the tab is visible, and on returning to the
 * tab when the last refresh is over 15s old. A hidden tab costs nothing.
 * Automatic refreshes wait while someone is typing or a dialog is open; the
 * menu's "Refresh now" always does. "Auto-refresh" in the same menu pauses
 * all automatic refreshes, remembered in this browser, and the icon changes
 * so a paused page never passes for a live one.
 *
 * Offline (`hooks/use-connection.ts`), automatic refreshes stop, "Refresh
 * now" is disabled and the icon carries a "!" badge in the brand colour; the menu says
 * why. When the connection returns the page refreshes once, unless paused.
 * See docs/architecture.md, "Keeping pages current".
 */
export function LiveRefresh() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [isPending, startTransition] = useTransition();
  const [spinning, setSpinning] = useState(false);
  const [updatedAt, setUpdatedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const lastRef = useRef(updatedAt);
  const [autoRefresh, setAutoRefresh] = useAutoRefresh();
  const paused = !autoRefresh;
  const { online } = useConnection();

  // `manual` is a click, which refetches every database query on screen;
  // automatic refreshes only the stale ones. Neither touches router reads.
  const refresh = useCallback((manual: boolean) => {
    const started = Date.now();
    lastRef.current = started;
    setSpinning(true);
    startTransition(() => router.refresh());
    void queryClient.refetchQueries({
      type: "active",
      predicate: (query) =>
        query.meta?.router !== true && (manual || query.isStale()),
    });
    window.setTimeout(() => setSpinning(false), MIN_SPIN_MS);
    setUpdatedAt(started);
    setNow(started);
  }, [router, queryClient]);

  // Offline there is nothing to fetch: a refresh would only sit in Next's
  // retry queue. Coming back, catch up once rather than waiting a minute.
  const wasOnline = useRef(online);
  useEffect(() => {
    const cameBack = online && !wasOnline.current;
    wasOnline.current = online;
    if (cameBack && !paused) refresh(false);
  }, [online, paused, refresh]);

  useEffect(() => {
    if (paused || !online) return;
    const auto = () => {
      if (document.visibilityState !== "visible" || isBusy()) return;
      refresh(false);
    };
    const timer = window.setInterval(auto, INTERVAL_MS);
    const onVisible = () => {
      if (Date.now() - lastRef.current >= FOCUS_MIN_AGE_MS) auto();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [refresh, paused, online]);

  // Keeps "Updated 40s ago" honest while the menu could be open.
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 10 * 1000);
    return () => window.clearInterval(tick);
  }, []);

  // A refresh held by Next while offline stays pending; it is not
  // "updating", so it must not spin.
  const busy = online && (isPending || spinning);
  const label = !online
    ? `Offline. Updated ${ago(now - updatedAt)}`
    : busy
      ? "Updating..."
      : `Updated ${ago(now - updatedAt)}`;
  const Icon = paused ? RefreshCwOff : RefreshCw;

  return (
    <DropdownMenu>
      {/* Ghost, like the nav's pills: no fill until hovered, and held
          filled while its menu is open so the menu has an anchor. Smaller
          than the bar's other icon buttons because it is a status first. */}
      <DropdownMenuTrigger
        render={<Button tone="ghost" scale="icon-sm" />}
        className="rounded-full data-popup-open:bg-sunken data-popup-open:text-foreground"
        aria-label={`${paused ? "Auto-refresh paused" : "Auto-refresh on"}. ${label}`}
      >
        <span className="relative">
          <Icon
            aria-hidden
            className={cn("size-4", busy && "motion-safe:animate-spin")}
          />
          {!online && (
            <span
              aria-hidden
              className="absolute -top-1.5 -right-1.5 grid size-3 place-items-center rounded-full bg-primary text-[9px] leading-none font-bold text-primary-foreground ring-2 ring-raised"
            >
              !
            </span>
          )}
        </span>
      </DropdownMenuTrigger>
      {/* Two rows, no header: each row carries its own status on the
          right, so the menu says when the page updated and whether it
          will again without a label block above the controls. */}
      <DropdownMenuContent align="end" className="w-60">
        {!online && (
          // Status, not an action: laid out like the Auto-refresh row so
          // the menu still reads as one list.
          <div
            role="status"
            className="flex items-center gap-2.5 px-3 py-2 text-sm font-medium"
          >
            <WifiOff className="size-4 shrink-0 text-primary" />
            <span className="flex flex-col">
              No connection
              <span className="text-xs font-normal text-muted-foreground">
                Updates when you&apos;re back online
              </span>
            </span>
          </div>
        )}
        <DropdownMenuItem
          disabled={!online}
          // Stays open, so the spin and "just now" are seen to land.
          closeOnClick={false}
          onClick={() => refresh(true)}
        >
          <RefreshCw
            className={cn("size-4", busy && "motion-safe:animate-spin")}
          />
          Refresh now
          <span className="ml-auto text-xs font-normal text-muted-foreground tabular-nums">
            {busy ? "Updating" : ago(now - updatedAt)}
          </span>
        </DropdownMenuItem>
        <DropdownMenuCheckboxItem
          checked={!paused}
          onCheckedChange={setAutoRefresh}
          // The tick is replaced by the switch drawn below.
          className="pr-3 [&>[data-slot=dropdown-menu-checkbox-item-indicator]]:hidden"
        >
          <Timer className="size-4" />
          <span className="flex flex-col">
            Auto-refresh
            <span className="text-xs font-normal text-muted-foreground">
              {paused ? "Paused on this browser" : "Every minute"}
            </span>
          </span>
          <SwitchMark on={!paused} />
        </DropdownMenuCheckboxItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// The pause preference, in localStorage. An external store rather than state
// so the server render (always live) and the client agree on hydration, and
// so pausing in one tab pauses the others (the `storage` event).
const pausedListeners = new Set<() => void>();

function subscribePaused(listener: () => void) {
  pausedListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    pausedListeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

function readPaused() {
  try {
    return window.localStorage.getItem(PAUSED_KEY) === "1";
  } catch {
    return false; // Storage blocked: stays live, the default.
  }
}

function writePaused(next: boolean) {
  try {
    if (next) window.localStorage.setItem(PAUSED_KEY, "1");
    else window.localStorage.removeItem(PAUSED_KEY);
  } catch {
    return; // Storage blocked: cannot be remembered, so nothing changes.
  }
  pausedListeners.forEach((listener) => listener());
}

/**
 * Whether the nav's automatic refresh is on. Database data only: a router
 * panel's Live switch is separate and is not affected by this.
 */
function useAutoRefresh() {
  const paused = useSyncExternalStore(subscribePaused, readPaused, () => false);
  const set = useCallback((on: boolean) => writePaused(!on), []);
  return [!paused, set] as const;
}

/**
 * A switch's look inside a menu row. Drawn, not the real `Switch`: the row
 * is already the checkbox (`aria-checked`), and a second control inside it
 * would be a button within a button.
 */
function SwitchMark({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "ml-auto flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors",
        on ? "bg-primary" : "bg-input/90"
      )}
    >
      <span
        className={cn(
          "size-3 rounded-full bg-background shadow-sm transition-transform",
          on && "translate-x-3"
        )}
      />
    </span>
  );
}

/**
 * Something the person is in the middle of: a focused field or an open
 * dialog. A refresh would not lose their input, but a figure or a row
 * changing under them mid-edit is disorienting.
 */
function isBusy() {
  const el = document.activeElement;
  if (
    el instanceof HTMLElement &&
    (el.isContentEditable || el.matches("input, textarea, select"))
  ) {
    return true;
  }
  return document.querySelector('[role="dialog"], [role="alertdialog"]') !== null;
}

function ago(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${Math.floor(s / 10) * 10}s ago`;
  const m = Math.floor(s / 60);
  return m === 1 ? "1 min ago" : `${m} min ago`;
}
