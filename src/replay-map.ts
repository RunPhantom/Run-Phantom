import { isCallId } from "./call-id";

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
// Calls that Run Phantom made itself. A dataset is graded after its last call, so nothing that arrives until then may push
// out the first. There are only as many as calls were made.
const callToTraceIds = new Map<string, string[]>();
/** Without looking at the form of the ID, because saved results ask this for every one of their calls. */
const claimsOn = (id: string) => callToTraceIds.get(id) ?? replayRunToTraceIds.get(id);

export function setReplayTrace(replayRunId: string, traceId: string): void {
  // Stitching follows the last writer. One earlier trace is enough to show that the ID is ambiguous.
  const claims = [...getReplayTraces(replayRunId).filter(id => id !== traceId), traceId].slice(-2);
  const map = isCallId(replayRunId) ? callToTraceIds : replayRunToTraceIds;
  map.delete(replayRunId);
  map.set(replayRunId, claims);
  while (replayRunToTraceIds.size > MAX_ENTRIES) {
    const oldest = replayRunToTraceIds.keys().next();
    if (oldest.done) break;
    replayRunToTraceIds.delete(oldest.value);
  }
}

export function getReplayTrace(replayRunId: string): string | undefined {
  return claimsOn(replayRunId)?.at(-1);
}

/** The latest distinct traces that carried this ID, at most two. */
export function getReplayTraces(replayRunId: string): readonly string[] {
  return claimsOn(replayRunId) ?? [];
}

/** What a restart of the daemon does to it. For tests. */
export function _clearReplayTraces(): void { replayRunToTraceIds.clear(); callToTraceIds.clear(); }
export function _replayTraceMapSize(): number {
  return replayRunToTraceIds.size;
}
