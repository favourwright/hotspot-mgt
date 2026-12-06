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
import { RefreshCw, RefreshCwOff } from "lucide-react";

import { Button } from "@/components/system/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/system/dropdown-menu";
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
 * refetches whichever client queries are already stale. Queries that read a
 * router keep their own longer stale times, so this never adds router load.
 *
 * Triggers: every minute while the tab is visible, and on returning to the
 * tab when the last refresh is over 15s old. A hidden tab costs nothing.
 * Automatic refreshes wait while someone is typing or a dialog is open; the
 * menu's "Refresh now" always does. "Auto-refresh" in the same menu pauses
 * all automatic refreshes, remembered in this browser, and the icon changes
 * so a paused page never passes for a live one. See docs/architecture.md,
 * "Keeping pages current".
 */
export function LiveRefresh() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [isPending, startTransition] = useTransition();
  const [spinning, setSpinning] = useState(false);
  const [updatedAt, setUpdatedAt] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const lastRef = useRef(updatedAt);
  const paused = useSyncExternalStore(subscribePaused, readPaused, () => false);

  const refresh = useCallback(() => {
    const started = Date.now();
    lastRef.current = started;
    setSpinning(true);
    startTransition(() => router.refresh());
    void queryClient.refetchQueries({ type: "active", stale: true });
    window.setTimeout(() => setSpinning(false), MIN_SPIN_MS);
    setUpdatedAt(started);
    setNow(started);
  }, [router, queryClient]);

  useEffect(() => {
    if (paused) return;
    const auto = () => {
      if (document.visibilityState !== "visible" || isBusy()) return;
      refresh();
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
  }, [refresh, paused]);

  // Keeps "Updated 40s ago" honest while the menu could be open.
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 10 * 1000);
    return () => window.clearInterval(tick);
  }, []);

  const busy = isPending || spinning;
  const label = busy ? "Updating..." : `Updated ${ago(now - updatedAt)}`;
  const Icon = paused ? RefreshCwOff : RefreshCw;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button tone="sunken" scale="icon" />}
        aria-label={`${paused ? "Auto-refresh paused" : "Auto-refresh on"}. ${label}`}
      >
        <Icon
          aria-hidden
          className={cn("size-4", busy && "motion-safe:animate-spin")}
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {/* Base UI's label throws outside a Group (see TopNav). */}
        <DropdownMenuGroup>
          <DropdownMenuLabel>
            <span className="block tabular-nums">{label}</span>
            <span className="block text-xs font-normal text-muted-foreground">
              {paused ? "Auto-refresh is paused" : "Refreshes every minute"}
            </span>
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={refresh}>
          <RefreshCw className="size-4" />
          Refresh now
        </DropdownMenuItem>
        <DropdownMenuCheckboxItem
          checked={!paused}
          onCheckedChange={(on) => writePaused(!on)}
        >
          Auto-refresh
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
