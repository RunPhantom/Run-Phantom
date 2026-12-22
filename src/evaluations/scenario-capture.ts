import { getDrizzleDb } from "../db";
import type { EvidenceOwner } from "./evidence-inventory";
import { loadSnapshot } from "./loader";
import { EVALUATION_LIMITS as L, type Snapshot } from "./protocol";
import { SCENARIO_LIMITS, type CapturedTurn } from "./scenario";
import { recordedTools } from "./tool-policy";
import { EvaluationError, parseId } from "./validation";

/** Recorded calls stay certain, so a gap can withhold a pass but never a proven failure. */
function unrecordedCalls(snapshot: Snapshot): CapturedTurn["unrecorded"] {
  if (snapshot.toolsComplete) return null;
  const tools = snapshot.unrecordedTools ?? null;
  return { tools, reason: tools ? `The model requested ${tools.join(", ")}, but not every request has a recorded run.`
    : "The capture does not show whether every tool the model requested ran." };
}

function observation(snapshot: Snapshot, start: number, end: number): CapturedTurn {
  const unavailable = (reason: string): CapturedTurn => ({
    runId: snapshot.runId, input: null, reply: null, calls: [], unrecorded: null, errors: null, unavailable: reason,
  });
  if (!snapshot.complete || snapshot.redacted || snapshot.truncated || snapshot.input === null ||
      !snapshot.output.complete || snapshot.output.value === null || snapshot.metrics.errorSpans === null) {
    return unavailable("The capture is incomplete, redacted or missing a clear reply.");
  }
  for (const [index, call] of snapshot.tools.entries()) {
    const prior = snapshot.tools[index - 1];
    if (call.startedAt === null || call.endedAt === null || call.endedAt < call.startedAt || call.startedAt < start || call.endedAt > end ||
        (prior && (prior.endedAt! > call.startedAt || prior.startedAt === call.startedAt))) {
      return unavailable("Tool timing is missing or overlaps. A strict call order cannot be established.");
    }
  }
  return {
    runId: snapshot.runId, input: snapshot.input, reply: snapshot.output.value,
    calls: recordedTools(snapshot).map(({ name, error, spanId }) => ({ name, error, spanId })),
    unrecorded: unrecordedCalls(snapshot),
    errors: snapshot.metrics.errorSpans, unavailable: null,
  };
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
      return observation(loadSnapshot(id, undefined, budget), row.started_at, row.last_updated_at);
    });
  })();
}
