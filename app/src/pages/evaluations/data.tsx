import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { evaluationsApi } from "../../api/evaluations";
import { experimentRefreshInterval } from "../../components/evaluations/overview-model";
import { Button } from "../../components/ui/button";

export function useDatasets() {
  return useQuery({ queryKey: ["evaluations", "datasets"], queryFn: evaluationsApi.datasets });
}

/** Read `data ?? []`: a failed poll keeps the last loaded list, so open results and unsaved review notes stay mounted. */
export function useExperiments() {
  return useQuery({
    queryKey: ["evaluations", "experiments"], queryFn: evaluationsApi.experiments,
    refetchInterval: query => experimentRefreshInterval(query.state.data, !!query.state.error),
    refetchOnWindowFocus: true,
  });
}

export function useRefreshEvaluations(before: (action: () => void) => void = action => action()) {
  const queryClient = useQueryClient();
  return () => before(() => { void queryClient.invalidateQueries({ queryKey: ["evaluations"] }); });
}

export function RefreshButton({ disabled, onRefresh }: { disabled: boolean; onRefresh: () => void }) {
  return <Button variant="outline" className="evaluation-refresh" disabled={disabled} onClick={onRefresh}>
    <RefreshCw aria-hidden="true" /><span>Refresh</span>
  </Button>;
}

export function EvaluationAlert({ message, onRefresh }: { message: string | undefined; onRefresh: () => void }) {
  if (!message) return null;
  return <div role="alert" className="evaluation-alert"><span>{message}</span>
    <Button variant="destructive-outline" size="sm" onClick={onRefresh}>Refresh evaluations</Button>
  </div>;
}
