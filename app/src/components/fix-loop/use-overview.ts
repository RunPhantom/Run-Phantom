import { useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { FixLoopOverview } from "../../../../src/evaluations/fix-loop-protocol";
import { fixLoopApi } from "../../api/fix-loop";
import { useRunPhantomEvent } from "../../hooks/use-runphantom-ws";

export const POLL_MS = 1000;
export const overviewKey = (runId: string) => ["fix-loop", "overview", runId] as const;
export const checkKey = (id: string) => ["fix-loop", "check", id] as const;

const REFRESH_MS = 1500;

export function useFixLoopOverview(runId: string) {
  const client = useQueryClient(), waiting = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(waiting.current), []);
  // Everything that this page knows was removed with the workspace. A reset also redraws what is on screen.
  useRunPhantomEvent("clear", () => { void client.resetQueries({ queryKey: ["fix-loop"] }); });
  // Steps that arrive late can take an answer back, so an answer on screen is asked for again. Many arrivals become one request.
  useRunPhantomEvent("spans", () => {
    if (!client.getQueryData<FixLoopOverview>(overviewKey(runId))?.checks.length) return;
    waiting.current ??= setTimeout(() => { waiting.current = undefined; void client.invalidateQueries({ queryKey: overviewKey(runId) }); void client.invalidateQueries({ queryKey: ["fix-loop", "check"] }); }, REFRESH_MS);
  });
  return useQuery({ queryKey: overviewKey(runId), queryFn: ({ signal }) => fixLoopApi.overview(runId, signal), retry: false, refetchOnWindowFocus: true,
    refetchInterval: query => query.state.data?.checks.some(check => check.status === "running") ? POLL_MS * 2 : false });
}
