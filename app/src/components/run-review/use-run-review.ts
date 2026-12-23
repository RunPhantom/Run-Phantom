import { useEffect } from "react";
import { useQueries, useQuery, useQueryClient, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import { ApiError } from "../../api/request";
import { runReviewApi, type AiReviewJob, type RunReview } from "../../api/run-review";
import { useRunPhantomEvent } from "../../hooks/use-runphantom-ws";

const KEY = "run-review", POLL_MS = 700;
const reviewKey = (runId: string) => [KEY, "run", runId] as const;
const jobKey = (id: string) => [KEY, "job", id] as const;

export const refreshReviews = (client: QueryClient, runIds: readonly string[]): void => { for (const runId of runIds) void client.invalidateQueries({ queryKey: reviewKey(runId) }); };

const reviewQuery = (runId: string) => ({
  queryKey: reviewKey(runId), queryFn: ({ signal }: { signal: AbortSignal }) => runReviewApi.review(runId, signal),
  // A deleted run stays deleted.
  retry: (count: number, error: Error) => count < 1 && !(error instanceof ApiError && error.status < 500), staleTime: 5000,
});

/** Follows the trace while the panel is open. Steps can still arrive after a run looks finished. */
export function useRunReview(runId: string, enabled: boolean): UseQueryResult<RunReview> {
  const client = useQueryClient(), query = useQuery({ ...reviewQuery(runId), enabled });
  useRunPhantomEvent<{ runIds?: string[] }>("spans", data => { if (enabled && data?.runIds?.includes(runId)) void client.invalidateQueries({ queryKey: reviewKey(runId) }); });
  useDropOnClear();
  return query;
}
export function useRunReviews(runIds: readonly string[], enabled: boolean): Array<UseQueryResult<RunReview>> {
  const client = useQueryClient(), chosen = new Set(runIds);
  useRunPhantomEvent<{ runIds?: string[] }>("spans", data => { if (enabled) for (const runId of data?.runIds ?? []) if (chosen.has(runId)) void client.invalidateQueries({ queryKey: reviewKey(runId) }); });
  useDropOnClear();
  return useQueries({ queries: runIds.map(runId => ({ ...reviewQuery(runId), enabled })) });
}
function useDropOnClear(): void {
  const client = useQueryClient();
  useRunPhantomEvent("clear", () => client.removeQueries({ queryKey: [KEY] }));
}

/**
 * The review by a model that has one of these runs open, or else the last one that was started for exactly these runs. It is
 * kept outside the panel, so closing the panel or changing the selection does not lose it.
 */
export function useReviewJob(runIds: readonly string[], active: string | null) {
  const client = useQueryClient(), lastKey = [KEY, "last", runIds.join(" ")] as const, id = active ?? client.getQueryData<string>(lastKey) ?? null;
  const query = useQuery({
    queryKey: jobKey(id ?? ""), enabled: id !== null, gcTime: Infinity, staleTime: 0, retry: false,
    queryFn: ({ signal }) => runReviewApi.job(id!, signal),
    // A lost connection comes back. Only the daemon can say that it does not know the review.
    refetchInterval: ({ state }) => state.error instanceof ApiError && state.error.status === 404 || state.data && state.data.status !== "running" ? false : POLL_MS,
  });
  const job = query.data ?? null, finished = job?.runs.filter(run => run.status === "done" || run.status === "notReviewed").map(run => run.runId).join(" ") ?? "";
  useEffect(() => { for (const runId of finished.split(" ").filter(Boolean)) void client.invalidateQueries({ queryKey: reviewKey(runId) }); }, [client, finished]);
  const set = (next: AiReviewJob) => { client.setQueryDefaults(lastKey, { gcTime: Infinity }); client.setQueryData(lastKey, next.id); client.setQueryData(jobKey(next.id), next); void client.invalidateQueries({ queryKey: jobKey(next.id) }); };
  return { job, lost: query.error instanceof ApiError && query.error.status === 404, offline: query.isError && !(query.error instanceof ApiError), set };
}
