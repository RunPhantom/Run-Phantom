// replayRunId -> OTLP traceId. The ingest handler records the mapping when a
// span carries a `replayRunId`; the replay system reads it instead of guessing
// by event-name + timestamp.

// Bounded because nothing ever removed an entry: a long-lived daemon that runs
// replays accumulates one string pair per replay for the life of the process.
// Entries are only read during the stitch poll right after a replay starts, so
// evicting the oldest costs nothing — and a miss still falls back to
// findRunByEventId against the database.
const MAX_ENTRIES = 1000;

const replayRunToTraceIds = new Map<string, string[]>();

export function setReplayTrace(replayRunId: string, traceId: string): void {
  // Stitching follows the last writer. One earlier trace is enough to show that the ID is ambiguous.
  const claims = [...getReplayTraces(replayRunId).filter(id => id !== traceId), traceId].slice(-2);
  replayRunToTraceIds.delete(replayRunId);
  replayRunToTraceIds.set(replayRunId, claims);
  while (replayRunToTraceIds.size > MAX_ENTRIES) {
    const oldest = replayRunToTraceIds.keys().next();
    if (oldest.done) break;
    replayRunToTraceIds.delete(oldest.value);
  }
}

export function getReplayTrace(replayRunId: string): string | undefined {
  return replayRunToTraceIds.get(replayRunId)?.at(-1);
}

/** The latest distinct traces that carried this ID, at most two. */
export function getReplayTraces(replayRunId: string): readonly string[] {
  return replayRunToTraceIds.get(replayRunId) ?? [];
}

/** What a restart of the daemon does to it. For tests. */
export function _clearReplayTraces(): void { replayRunToTraceIds.clear(); }
export function _replayTraceMapSize(): number {
  return replayRunToTraceIds.size;
}
