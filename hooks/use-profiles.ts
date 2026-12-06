import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { profilesService } from "@/services/admin-service";

export const PROFILES_QUERY_KEY = ["profiles"];

export function useProfiles(locationId: string | null) {
  return useQuery({
    // Read off a router, so nothing refetches it in passing: the nav's
    // auto-refresh skips it and returning to the tab does not trigger it
    // (components/system/live-refresh.tsx).
    meta: { router: true },
    refetchOnWindowFocus: false,
    queryKey: locationId ? [...PROFILES_QUERY_KEY, locationId] : PROFILES_QUERY_KEY,
    queryFn: () => (locationId ? profilesService.getAll(locationId) : Promise.resolve([])),
    enabled: !!locationId,
  });
}

export function useCreateProfile() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      locationId,
      data,
    }: {
      locationId: string;
      data: {
        name: string;
        rateLimit?: string;
        keepaliveTimeout?: string;
        sharedUsers?: string;
      };
    }) => profilesService.create(locationId, data),
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ 
        queryKey: [...PROFILES_QUERY_KEY, variables.locationId] 
      });
    },
  });
}
