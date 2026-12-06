import { useQuery } from "@tanstack/react-query";
import { apiClient } from "@/lib/api-client";
import type { HotspotCounts } from "@/lib/hotspot-counts";

export const HOTSPOT_COUNTS_QUERY_KEY = ["hotspot-counts"];

/**
 * Router-backed dashboard tiles. Loaded from the client, never in the
 * page's server render: these totals come from hardware in a shop behind a
 * WireGuard tunnel, and the dashboard must not be as slow, or as likely to
 * fail, as the least reachable router.
 */
export function useHotspotCounts() {
  return useQuery({
    // Read off a router, so nothing refetches it in passing: the nav's
    // auto-refresh skips it and returning to the tab does not trigger it
    // (components/system/live-refresh.tsx).
    meta: { router: true },
    refetchOnWindowFocus: false,
    queryKey: HOTSPOT_COUNTS_QUERY_KEY,
    queryFn: async (): Promise<HotspotCounts> => {
      const response = await apiClient.get("/api/admin/hotspot-counts");
      return response.data;
    },
    staleTime: 30 * 1000,
  });
}
