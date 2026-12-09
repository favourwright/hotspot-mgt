"use client";

import { useEffect, useSyncExternalStore } from "react";
import { onlineManager } from "@tanstack/react-query";
import { useOffline } from "next/offline";

/**
 * Whether this browser can reach the app right now. The only place that
 * imports `next/offline`: Next's offline support is experimental, so if it
 * changes, this file is what changes.
 *
 * Two signals, either of which means offline:
 * - Next's `useOffline()` (`experimental.useOffline` in next.config.ts).
 *   Flips on when a navigation, refresh or Server Action fails on the
 *   network, which catches what `navigator.onLine` misses (a captive
 *   portal, broken DNS, the server down), and polls with HEAD requests
 *   until it can reach us again. The flag is also what stops a failed
 *   `router.refresh()` falling back to a full browser navigation, which is
 *   what used to land people on the browser's "no internet" page.
 * - The browser's own `offline` state. `navigator.onLine === false` is
 *   reliable (only `true` lies), and it keeps this hook working if Next's
 *   hook ever stops reporting.
 *
 * It also tells TanStack Query, whose own online tracking trusts
 * `navigator.onLine` alone, so client queries pause and resume with the
 * same signal as the server-rendered page.
 */
export function useConnection() {
  const nextOffline = useOffline();
  const browserOffline = useSyncExternalStore(
    subscribeBrowser,
    () => !navigator.onLine,
    () => false
  );
  const online = !nextOffline && !browserOffline;

  useEffect(() => {
    onlineManager.setOnline(online);
  }, [online]);

  return { online };
}

function subscribeBrowser(listener: () => void) {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}
