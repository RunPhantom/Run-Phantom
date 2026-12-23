import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { conversationsApi } from "../../../api/evaluations-e";
import { Button } from "../../ui/button";
import { ended, isPlaying } from "./outcome";

/** A result can start in another tab, and a pass is withdrawn when its trace changes. */
export const HISTORY_REFRESH_MS = 5000;
export const playKey = (id: string) => ["evaluations", "conversation-run", id];
/** Follows one play until it ends. A failed look keeps the last known transcript on screen. */
export function usePlay(id: string) {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: playKey(id), queryFn: ({ signal }) => conversationsApi.run(id, signal), enabled: !!id, retry: false,
    refetchInterval: ({ state: { data } }) => !data ? false : isPlaying(data) ? 1000 : data.verdict === "pass" ? HISTORY_REFRESH_MS : false });
  const stop = useMutation({ mutationFn: async () => {
    // A look that started before the stop would show it as running again.
    await queryClient.cancelQueries({ queryKey: playKey(id) });
    return conversationsApi.stop(id);
  }, onSuccess: run => { queryClient.setQueryData(playKey(id), run); } });
  const playing = !!query.data && isPlaying(query.data), was = useRef(playing);
  useEffect(() => {
    if (was.current && !playing) for (const key of ["conversations", "conversation-history", "conversations-played"]) void queryClient.invalidateQueries({ queryKey: ["evaluations", key] });
    was.current = playing;
  }, [playing, queryClient]);
  return { run: query.data, loading: query.isLoading, error: stop.error ?? query.error, refetch: () => { stop.reset(); void query.refetch(); }, stop: () => stop.mutate(), stopping: stop.isPending };
}
export function RunProblem({ play }: { play: ReturnType<typeof usePlay> }) {
  if (play.loading) return <p role="status" className="evaluation-meta">Loading the conversation…</p>;
  if (!play.error) return null;
  return <div role="alert" className="evaluation-alert"><span>{ended(play.error.message)}{play.run ? " The last known state is shown." : ""}</span><Button size="sm" variant="destructive-outline" onClick={play.refetch}>Try again</Button></div>;
}
