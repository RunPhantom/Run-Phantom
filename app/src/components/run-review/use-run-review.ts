import { useEffect } from "react";
import { useQueries, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { ApiError } from "../../api/request";
import { runReviewApi, type AiReviewJob, type RunReview } from "../../api/run-review";
import { useRunPhantomEvent } from "../../hooks/use-runphantom-ws";

const KEY = "run-review", POLL_MS = 700;
const reviewKey = (runId: string) => [KEY, "run", runId] as const;
const jobKey = (runIds: readonly string[]) => [KEY, "job", runIds.join(" ")] as const;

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
  useDropOnClear();
  return useQueries({ queries: runIds.map(runId => ({ ...reviewQuery(runId), enabled })) });
}
function useDropOnClear(): void {
  const client = useQueryClient();
  useRunPhantomEvent("clear", () => client.removeQueries({ queryKey: [KEY] }));
}

/** The running or last AI review of these runs. It is kept outside the panel, so closing the panel does not lose it. */
export function useReviewJob(runIds: readonly string[]) {
  const client = useQueryClient(), key = jobKey(runIds);
  const saved = client.getQueryData<AiReviewJob>(key);
  const query = useQuery({
    queryKey: key, enabled: saved !== undefined, gcTime: Infinity, staleTime: Infinity, retry: 2,
    queryFn: ({ signal }) => { const known = client.getQueryData<AiReviewJob>(key); if (!known) throw new Error("No review was started."); return runReviewApi.job(known.id, signal); },
    refetchInterval: ({ state }) => state.data?.status === "running" && state.status !== "error" ? POLL_MS : false,
  });
  const job = query.data ?? null, done = job?.runs.filter(run => run.status === "done").map(run => run.runId).join(" ") ?? "";
  useEffect(() => { for (const runId of done.split(" ").filter(Boolean)) void client.invalidateQueries({ queryKey: reviewKey(runId) }); }, [client, done]);
  return { job, lost: query.isError, set: (next: AiReviewJob | null) => { if (next) client.setQueryData(key, next); else client.removeQueries({ queryKey: key }); } };
}
