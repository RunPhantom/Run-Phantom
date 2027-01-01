import { useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePolledQuery } from "../../hooks/use-polled-query";
import { evaluationsApi } from "../../api/evaluations";
import { experimentsApi } from "../../api/evaluations-c";

const active = (status: string | undefined) => status === "queued" || status === "running";

/** How often a finished result is read again: later steps of an agent run take it back, and another window can change the baseline. */
export const LATE_POLL_MS = 5000;
/** The facts behind one decision. `waiting` reads them again while either side is still being graded, and `mayChange` afterwards as well. */
export function useRelease(experimentId: string, baseline: string | undefined, enabled: boolean, waiting = false, mayChange = false) {
  return usePolledQuery({
    queryKey: ["evaluations", "release", experimentId, baseline ?? ""], queryFn: ({ signal }) => experimentsApi.release(experimentId, baseline, signal),
    enabled, retry: 1, refetchInterval: ({ state }) => waiting || state.data?.waiting?.code === "regrading" ? 1000 : mayChange || baseline === "approved" ? LATE_POLL_MS : false, ...(mayChange || baseline === "approved" ? { refetchOnWindowFocus: true } : {}),
  });
}
/** Follows the experiment list, so a result that has just finished is never missing from it. */
export function useOverview() {
  const list = useQuery({ queryKey: ["evaluations", "experiments"], queryFn: evaluationsApi.experiments });
  const state = list.data?.map(item => `${item.id}:${item.status}`).join() ?? "", seen = useRef(state);
  const overview = usePolledQuery({ queryKey: ["evaluations", "overview"], queryFn: ({ signal }) => experimentsApi.overview(signal), staleTime: 0, refetchInterval: 5000, refetchOnWindowFocus: true }), { refetch } = overview;
  useEffect(() => { if (seen.current !== state) { seen.current = state; void refetch(); } }, [state, refetch]);
  return overview;
}
export const useBaselines = (datasetId: string) => usePolledQuery({ queryKey: ["evaluations", "baselines", datasetId], queryFn: ({ signal }) => experimentsApi.baselines(datasetId, signal), enabled: !!datasetId, retry: 1, refetchInterval: 10_000, refetchOnWindowFocus: true });

export function useRefreshExperiments() {
  const client = useQueryClient();
  return () => client.invalidateQueries({ queryKey: ["evaluations"] });
}
export { active as isActive };
