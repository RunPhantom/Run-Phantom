import type { MonitorPreview, MonitorRequest, MonitorRow } from "../../../../src/evaluations/monitor-protocol";
import { UNAVAILABLE_EVIDENCE } from "../../../../src/evaluations/protocol";
import { redactText } from "../../../../src/verification/serialization";
import type { Run } from "../../utils/types";
import { evaluationsApi } from "../../api/evaluations";
import { listRunsPage, lookupRunFacts } from "../../api/runs";

const WINDOW = 8, MAX_PENDING = 32;
type RunFact = Pick<Run, "id" | "last_updated_at" | "finished" | "capture_completion">;
export type DisplayRow = MonitorRow | { runId: string; status: "incomplete" };
type Entry = { row: DisplayRow; updatedAt: number };
export interface MonitorReads {
  recent: (signal: AbortSignal) => Promise<RunFact[]>;
  changed: (ids: string[], signal: AbortSignal) => Promise<RunFact[]>;
  check: (request: MonitorRequest, signal: AbortSignal) => Promise<MonitorPreview>;
}
const local: MonitorReads = {
  recent: async signal => (await listRunsPage({ limit: String(WINDOW), agentsOnly: "1" }, signal)).runs,
  changed: async (ids, signal) => [...(await lookupRunFacts(ids, signal)).values()],
  check: evaluationsApi.monitor,
};
function validId(id: unknown): id is string {
  return typeof id === "string" && !!id.trim() && id.length <= 128 && id !== "." && id !== ".."
    && !id.includes(String.fromCharCode(0)) && !UNAVAILABLE_EVIDENCE.test(id) && redactText(id) === id;
}

/** A visible, read-only session. No polling or retained payloads. */
export function startMonitor(options: Omit<MonitorRequest, "runIds">, watch: boolean,
  events: { publish: (rows: DisplayRow[]) => void; fail: (message: string) => void },
  reads: MonitorReads = local, coalesceMs = 500) {
  const controller = new AbortController(), { signal } = controller;
  const pending = new Set<string>();
  let entries: Entry[] = [], running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function stop(message?: string) {
    if (signal.aborted) return;
    controller.abort();
    clearTimeout(timer);
    pending.clear();
    entries = [];
    if (message) events.fail(message);
  }

  function schedule() {
    if (running || timer !== undefined || !pending.size || signal.aborted) return;
    timer = setTimeout(() => {
      timer = undefined;
      const batch = [...pending].slice(0, WINDOW);
      for (const id of batch) pending.delete(id);
      void refresh(batch);
    }, coalesceMs);
  }

  async function refresh(ids?: string[]) {
    running = true;
    try {
      const facts = ids ? await reads.changed(ids, signal) : await reads.recent(signal);
      if (signal.aborted) return;
      const selected = facts.filter(run => validId(run.id) && (!ids || ids.includes(run.id)))
        .sort((a, b) => b.last_updated_at - a.last_updated_at).slice(0, WINDOW);
      const runIds = selected.filter(run => run.finished === 1 && run.capture_completion !== "unavailable").map(run => run.id);
      const checked = new Map<string, MonitorRow>();
      if (runIds.length) {
        const result = await reads.check({ ...options, runIds }, signal);
        if (signal.aborted) return;
        if (result.datasetId !== options.datasetId || result.version !== options.version || result.samplePercent !== options.samplePercent
          || result.rows.length !== runIds.length || result.rows.some((row, index) => row.runId !== runIds[index])) {
          return stop("The results did not match the requested runs. Preview again.");
        }
        for (const row of result.rows) checked.set(row.runId, row);
      }
      const fresh = selected.map<Entry>(run => ({
        updatedAt: run.last_updated_at,
        row: checked.get(run.id) ?? { runId: run.id, status: "incomplete" },
      }));
      // A new span supersedes an in-flight result. Event order can differ from capture order.
      entries = [...fresh, ...entries.filter(({ row }) => !ids?.includes(row.runId))]
        .filter(({ row }) => !pending.has(row.runId)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, WINDOW);
      events.publish(entries.map(entry => entry.row));
    } catch {
      stop("Could not check the runs. Verify the selected revision and preview again.");
    } finally {
      running = false;
      schedule();
    }
  }

  function receive(ids: unknown) {
    if (!watch || signal.aborted || !Array.isArray(ids)) return;
    for (const id of ids) {
      if (!validId(id)) continue;
      pending.add(id);
      if (pending.size > MAX_PENDING) return stop("Too many runs changed at once. Preview recent runs to catch up.");
    }
    if (entries.some(({ row }) => pending.has(row.runId))) {
      entries = entries.filter(({ row }) => !pending.has(row.runId));
      events.publish(entries.map(entry => entry.row));
    }
    schedule();
  }

  void refresh();
  return { receive, stop };
}
