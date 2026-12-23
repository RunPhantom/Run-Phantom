import { useQuery, useQueryClient } from "@tanstack/react-query";
import { experimentsApi } from "../../api/evaluations-c";

const active = (status: string | undefined) => status === "queued" || status === "running";

/** The facts behind one decision. It is read again while either side is still being graded. */
export function useRelease(experimentId: string, baseline: string | undefined, enabled: boolean, waiting = false) {
  return useQuery({
    queryKey: ["evaluations", "release", experimentId, baseline ?? ""], queryFn: ({ signal }) => experimentsApi.release(experimentId, baseline, signal),
    enabled, retry: 1, refetchInterval: ({ state }) => waiting || state.data?.evidence.problems.includes("unfinished") || state.data?.evidence.baselineProblems.includes("unfinished") ? 1000 : false,
  });
}
export const useOverview = () => useQuery({ queryKey: ["evaluations", "overview"], queryFn: ({ signal }) => experimentsApi.overview(signal), refetchInterval: 5000, refetchOnWindowFocus: true });
export const useBaselines = (datasetId: string) => useQuery({ queryKey: ["evaluations", "baselines", datasetId], queryFn: ({ signal }) => experimentsApi.baselines(datasetId, signal), enabled: !!datasetId, retry: 1 });

export function useRefreshExperiments() {
  const client = useQueryClient();
  return () => client.invalidateQueries({ queryKey: ["evaluations"] });
}
export { active as isActive };
