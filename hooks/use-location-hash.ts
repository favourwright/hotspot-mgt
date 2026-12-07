"use client";

import { useSyncExternalStore } from "react";

/**
 * The URL's hash, without the "#", kept in step with the address bar.
 *
 * `replaceState` fires no `hashchange`, so `setLocationHash` announces its
 * own changes with a local event that the subscription also listens to.
 */
const LOCAL_EVENT = "location-hash-set";

function subscribe(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  window.addEventListener(LOCAL_EVENT, onChange);
  return () => {
    window.removeEventListener("hashchange", onChange);
    window.removeEventListener(LOCAL_EVENT, onChange);
  };
}

function readHash() {
  return decodeURIComponent(window.location.hash.slice(1));
}

export function useLocationHash(): string {
  // The server has no hash: render with none, then pick it up on hydration.
  return useSyncExternalStore(subscribe, readHash, () => "");
}

/**
 * Point the address bar at `id`, or drop the hash when `id` is null, without
 * adding a history entry or scrolling. Opening and closing a dozen answers
 * should not mean a dozen presses of Back.
 */
export function setLocationHash(id: string | null) {
  const { pathname, search } = window.location;
  window.history.replaceState(null, "", id ? `${pathname}${search}#${encodeURIComponent(id)}` : `${pathname}${search}`);
  window.dispatchEvent(new Event(LOCAL_EVENT));
}
