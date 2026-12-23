import type { Snapshot, SnapshotRun, SnapshotSpan } from "./protocol";

/** Adds tool results, reported checks and the reconciled inventory to a snapshot. Adds nothing yet, so new checks stay unknown. */
export const SNAPSHOT_EXTRAS_READY = false;
export function addSnapshotExtras(snapshot: Snapshot, _run: SnapshotRun, _spans: readonly SnapshotSpan[]): Snapshot { return snapshot; }
