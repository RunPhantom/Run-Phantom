import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { getReplayTraces } from "../replay-map";

/** What a turn's verdict was based on. */
export interface TurnEvidence { turnId: string; runId: string; digest: string }
export const LATE_STEPS = "New steps arrived after this turn was checked. Play the conversation again.";
const SECOND_TRACE = "Another trace claimed this turn after it was checked. Play the conversation again.";
const UNKNOWN_TRACE = "This conversation has another trace that is not part of any turn, so some steps may be missing. Put all steps of a turn in one trace.";

const REPORTED = ["runphantom.conversation.id", "ai.telemetry.metadata.runphantom.convoId"];
/**
 * The conversation that the agent reported. A framework can put a session ID of its own on other steps, and the run
 * keeps whichever came first, so the explicit attribute wins. Null when steps report different conversations.
 */
export function conversationOf(db: Database, runId: string): string | null {
  const reported = new Set<string>();
  for (const { attributes } of db.query("SELECT attributes FROM spans WHERE run_id=? AND (instr(attributes,'runphantom.conversation.id') OR instr(attributes,'runphantom.convoId'))").iterate(runId) as Iterable<{ attributes: string }>) {
    let values: Record<string, unknown>;
    try { values = JSON.parse(attributes) as Record<string, unknown>; } catch { continue; }
    for (const key of REPORTED) if (typeof values[key] === "string") reported.add(values[key]);
  }
  if (reported.size) return reported.size === 1 ? [...reported][0] : null;
  return (db.query("SELECT convo_id conversation FROM runs WHERE id=?").get(runId) as { conversation: string | null } | null)?.conversation ?? null;
}

/** Covers everything a check can read. Sending the same step again unchanged leaves it as it was. Null when the run is gone. */
export function traceDigest(db: Database, runId: string): string | null {
  if (!db.query("SELECT 1 FROM runs WHERE id=?").get(runId)) return null;
  const hash = createHash("sha256").update(JSON.stringify(conversationOf(db, runId)));
  for (const span of db.query(`SELECT id,parent_span_id,name,span_type,status,start_time_ms,end_time_ms,input_payload,output_payload,model,provider,input_tokens,output_tokens,attributes,otlp_evidence
    FROM spans WHERE run_id=? ORDER BY id`).iterate(runId)) hash.update(JSON.stringify(span));
  return hash.digest("hex");
}

/**
 * Turns whose evidence no longer stands, with the reason. Used before every send, at the end and whenever a saved result
 * is read, so a pass never outlives what it was made from. `null` as a reason means that the run was deleted.
 * `carriers` are more runs known to have reported this conversation.
 */
export function brokenEvidence(db: Database, conversationId: string, evidence: readonly TurnEvidence[], carriers: readonly string[] = []): Map<string, string | null> {
  const broken = new Map<string, string | null>(), known = new Set(evidence.map(item => item.runId));
  for (const { turnId, runId, digest } of evidence) {
    const others = db.query("SELECT 1 FROM runs WHERE event_id=? AND id<>? LIMIT 1").get(turnId, runId) !== null || getReplayTraces(turnId).some(id => id !== runId);
    const current = traceDigest(db, runId);
    if (others) broken.set(turnId, SECOND_TRACE);
    else if (current === null) broken.set(turnId, null);
    else if (current !== digest) broken.set(turnId, LATE_STEPS);
  }
  // Every play has a new conversation ID, so any other trace that carries it holds steps that no turn was checked for.
  const last = evidence.at(-1);
  if (last && !broken.get(last.turnId)) {
    const seen = (db.query("SELECT id FROM runs WHERE convo_id=? LIMIT ?").all(conversationId, evidence.length + 1) as Array<{ id: string }>).map(run => run.id);
    if ([...seen, ...carriers].some(id => !known.has(id))) broken.set(last.turnId, UNKNOWN_TRACE);
  }
  return broken;
}
