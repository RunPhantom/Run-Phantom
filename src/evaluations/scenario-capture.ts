import { getDrizzleDb } from "../db";
import type { EvidenceOwner } from "./evidence-inventory";
import { loadSnapshot } from "./loader";
import { EVALUATION_LIMITS as L, type Snapshot } from "./protocol";
import { SCENARIO_LIMITS, type CapturedTurn } from "./scenario";
import { doubtReason, recordedTools, toolEvidence } from "./tool-evidence";
import { EvaluationError, parseId } from "./validation";

export function capturedTurn(snapshot: Snapshot, start: number, end: number): CapturedTurn {
  const unavailable = (reason: string): CapturedTurn => ({
    runId: snapshot.runId, input: null, reply: null, calls: [], unrecorded: null, errors: null, unavailable: reason,
  });
  const incomplete = "The capture is incomplete, redacted or missing a clear reply.";
  if (!snapshot.complete || snapshot.input === null) return unavailable(incomplete);
  const timing = "Tool timing is missing or overlaps. A strict call order cannot be established.";
  if (snapshot.tools.some(call => call.startedAt === null || call.endedAt === null || call.endedAt < call.startedAt ||
      call.startedAt < start || call.endedAt > end)) return unavailable(timing);
  const evidence = toolEvidence(snapshot);
  const turn: CapturedTurn = {
    runId: snapshot.runId, input: snapshot.input, reply: snapshot.output.value,
    calls: recordedTools(snapshot).map(({ name, error, spanId }) => ({ name, error, spanId })),
    unrecorded: evidence.unrecorded?.length === 0 ? null
      : { tools: evidence.unrecorded && [...evidence.unrecorded], reason: `${doubtReason(evidence)}.`, ...(evidence.unrecorded === null && evidence.contentMissing ? { contentMissing: true as const } : {}),
        ...(evidence.unrecorded === null && evidence.modelCallMissing ? { modelCallMissing: true as const } : {}) },
    ...(evidence.mentioned ? { mentioned: evidence.mentioned } : {}), errors: snapshot.metrics.errorSpans, unavailable: null,
  };
  // The recorded calls belong to this turn even if its reply or their order is unknown, so they can still break the script.
  const withheld = snapshot.redacted || snapshot.truncated || !snapshot.output.complete || snapshot.output.value === null || snapshot.metrics.errorSpans === null;
  const overlaps = snapshot.tools.some((call, index) => index > 0 &&
    (snapshot.tools[index - 1].endedAt! > call.startedAt! || snapshot.tools[index - 1].startedAt === call.startedAt));
  return withheld || overlaps ? { ...turn, reply: null, unavailable: withheld ? incomplete : timing } : turn;
}

/** The selected run anchors one complete, ordered local conversation in a single database read. */
export function loadScenarioTurns(owner: EvidenceOwner, runId: string): CapturedTurn[] {
  const db = owner.database;
  if (owner.scope.kind !== "local" || owner.scope.id !== "local" || db !== getDrizzleDb().$client) {
    throw new EvaluationError("Scenario captures require the current local workspace.", 403);
  }
  return db.transaction(() => {
    owner.authorize("normalized_read", null);
    const anchor = db.query(`SELECT CASE WHEN length(CAST(convo_id AS BLOB)) BETWEEN 1 AND 512 THEN convo_id END AS conversation
      FROM runs WHERE id=?`).get(parseId(runId)) as { conversation: string | null } | null;
    if (!anchor) throw new EvaluationError("Run not found.", 404);
    owner.authorize("normalized_read", { kind: "run", id: runId });
    if (!anchor.conversation?.trim()) throw new EvaluationError("Choose a run with a recorded conversation ID.", 409);
    const rows = db.query(`SELECT CASE WHEN length(CAST(r.id AS BLOB)) <= 512 THEN r.id END AS id,
      r.user_id IS source.user_id AS same_user, r.started_at, r.last_updated_at
      FROM runs r JOIN runs source ON source.id=? WHERE r.convo_id=? LIMIT ?`)
      .all(runId, anchor.conversation, SCENARIO_LIMITS.turns + 1) as Array<{ id: string | null; same_user: number; started_at: number; last_updated_at: number }>;
    if (rows.length > SCENARIO_LIMITS.turns) throw new EvaluationError(`Choose a conversation with at most ${SCENARIO_LIMITS.turns} turns.`, 413);
    if (!rows.some(row => row.id === runId) || rows.some(row => !row.same_user)) {
      throw new EvaluationError("The conversation cannot be tied to a single user.", 409);
    }
    rows.sort((left, right) => left.started_at - right.started_at);
    const budget = { remainingSpans: L.MAX_SPANS, remainingBytes: L.MAX_ACQUIRED_PAYLOAD_BYTES };
    return rows.map((row, index) => {
      const previous = rows[index - 1];
      if (!Number.isSafeInteger(row.started_at) || !Number.isSafeInteger(row.last_updated_at) ||
          row.last_updated_at < row.started_at || (previous && (row.started_at <= previous.started_at || row.started_at < previous.last_updated_at))) {
        throw new EvaluationError("These turns overlap or lack reliable timestamps. Choose an ordered conversation.", 409);
      }
      const id = parseId(row.id);
      owner.authorize("normalized_read", { kind: "run", id });
      return capturedTurn(loadSnapshot(id, undefined, budget), row.started_at, row.last_updated_at);
    });
  })();
}
