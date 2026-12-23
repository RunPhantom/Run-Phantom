import type { Database } from "bun:sqlite";
import { getReplayTraces } from "../replay-map";

export interface TraceWait {
  status: "settled" | "missing" | "conflicting" | "unsettled"; runId: string | null; updatedAt: number | null; spanCount: number;
}
export interface TraceWaitOptions { waitMs: number; quietMs: number; signal: AbortSignal; assertCurrent: () => void }
export type WaitForTraces = (eventIds: readonly string[], options: TraceWaitOptions) => Promise<ReadonlyMap<string, TraceWait>>;

const POLL_MS = 200;
interface Watched { runs: Set<string>; conflicting: boolean; state: string; changedAt: number; result: TraceWait }
export interface TraceWaitClock { now: () => number; sleep: (ms: number, signal: AbortSignal) => Promise<void> }
const clock: TraceWaitClock = {
  now: () => performance.now(),
  sleep: (ms, signal) => new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  }),
};

/**
 * Finds the trace that each agent call produced. It only reads. An event ID that ever pointed at two runs, or a run that
 * two of the IDs claimed, stays `conflicting` even when it looks clean later. Rejects when the signal is aborted.
 */
export function createTraceWait(database: () => Database, { now, sleep }: TraceWaitClock = clock): WaitForTraces {
  return async (eventIds, { waitMs, quietMs, signal, assertCurrent }) => {
    const deadline = now() + waitMs, owners = new Map<string, string>();
    const watched = new Map(eventIds.map((id): [string, Watched] => [id, { runs: new Set(), conflicting: false, state: "", changedAt: 0, result: { status: "missing", runId: null, updatedAt: null, spanCount: 0 } }]));
    for (;;) {
      signal.throwIfAborted();
      assertCurrent();
      const db = database(), time = now();
      db.transaction(() => {
        for (const [eventId, item] of watched) {
          const claims = db.query("SELECT id FROM runs WHERE event_id=? LIMIT 2").all(eventId) as Array<{ id: string }>;
          for (const runId of [...claims.map(row => row.id), ...getReplayTraces(eventId)]) {
            item.runs.add(runId);
            const owner = owners.get(runId) ?? eventId;
            owners.set(runId, owner);
            if (owner !== eventId) item.conflicting = watched.get(owner)!.conflicting = true;
          }
          if (item.runs.size > 1) item.conflicting = true;
        }
        for (const item of watched.values()) {
          if (item.conflicting) { item.result = { status: "conflicting", runId: null, updatedAt: null, spanCount: 0 }; continue; }
          const [runId] = item.runs;
          const row = runId === undefined ? null : db.query("SELECT last_updated_at updatedAt,(SELECT count(*) FROM spans WHERE run_id=runs.id) spanCount FROM runs WHERE id=?").get(runId) as { updatedAt: number | null; spanCount: number } | null;
          // A step that is sent again with more in it changes neither the count nor the time.
          const { bytes } = db.query("SELECT total(coalesce(length(input_payload),0)+coalesce(length(output_payload),0)+coalesce(length(attributes),0)) bytes FROM spans WHERE run_id=?").get(runId ?? "") as { bytes: number };
          if (!row?.spanCount) { item.state = ""; item.result = { status: "missing", runId: null, updatedAt: null, spanCount: 0 }; continue; }
          const state = `${row.spanCount}:${row.updatedAt}:${bytes}`;
          if (state !== item.state) { item.state = state; item.changedAt = time; }
          item.result = { status: time - item.changedAt >= quietMs ? "settled" : "unsettled", runId, ...row };
        }
      })();
      const results = [...watched].map(([id, item]) => [id, item.result] as const);
      const left = deadline - now();
      if (left <= 0 || results.every(([, { status }]) => status === "settled" || status === "conflicting")) return new Map(results);
      await sleep(Math.min(POLL_MS, left), signal);
    }
  };
}
