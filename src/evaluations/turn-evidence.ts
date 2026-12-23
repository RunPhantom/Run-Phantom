import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { replayRunIdOf } from "../parse";
import { getReplayTraces } from "../replay-map";

/** What a turn's verdict was based on. */
export interface TurnEvidence { turnId: string; runId: string; digest: string }
export const LATE_STEPS = "New steps arrived after this turn was checked. Play the conversation again.";
const SECOND_TRACE = "Another trace claimed this turn after it was checked. Play the conversation again.";
const UNKNOWN_TRACE = "This conversation has another trace that is not part of any turn, so some steps may be missing. Put all steps of a turn in one trace.";

const EVENT_NAMES = ["runphantom.event.id", "ai.telemetry.metadata.runphantom.eventId", "traceloop.association.properties.event_id"];
/** Only steps whose text holds one of these words are read, because a trace can have thousands. */
function* attributesOf(db: Database, runId: string, words: readonly string[]): Generator<Record<string, unknown>> {
  for (const { attributes } of db.query(`SELECT attributes FROM spans WHERE run_id=? AND (${words.map(() => "instr(attributes,?)").join(" OR ")})`).iterate(runId, ...words) as Iterable<{ attributes: string }>) {
    try { yield JSON.parse(attributes) as Record<string, unknown>; } catch { /* Nothing readable was reported here. */ }
  }
}

const REPORTED = ["runphantom.conversation.id", "ai.telemetry.metadata.runphantom.convoId", "traceloop.association.properties.convo_id"];
/** Frameworks fill these with sessions of their own. */
const SESSIONS = ["gen_ai.conversation.id", "session.id"];
/**
 * The conversation that the agent reported. A framework can put a session ID of its own on other steps, and the run
 * keeps whichever came first, so the explicit attribute wins. Null when steps report different conversations.
 */
export function conversationOf(db: Database, runId: string): string | null {
  const reported = new Set<string>();
  for (const values of attributesOf(db, runId, ["runphantom.conversation.id", "runphantom.convoId", "traceloop.association"])) for (const key of REPORTED) if (typeof values[key] === "string") reported.add(values[key]);
  if (reported.size) return reported.size === 1 ? [...reported][0] : null;
  return (db.query("SELECT convo_id conversation FROM runs WHERE id=?").get(runId) as { conversation: string | null } | null)?.conversation ?? null;
}

/** Every conversation and turn that any step or live message of this trace names. The run itself keeps only one of each. */
export function idsNamedIn(db: Database, runId: string): Set<string> {
  const run = db.query("SELECT event_id turn,convo_id conversation FROM runs WHERE id=?").get(runId) as { turn: string | null; conversation: string | null } | null;
  const ids = new Set<string>([run?.turn, run?.conversation].filter(id => !!id) as string[]);
  for (const values of attributesOf(db, runId, ["runphantom", "traceloop.association", "conversation.id", "session.id"])) {
    for (const id of [...[...REPORTED, ...SESSIONS, ...EVENT_NAMES].map(key => values[key]), replayRunIdOf(key => values[key])]) if (typeof id === "string" && id) ids.add(id);
  }
  for (const id of liveIds(db, runId, ["eventId", "event_id", "convoId"])) ids.add(id);
  return ids;
}
function* liveIds(db: Database, runId: string, keys: readonly string[]): Generator<string> {
  for (const { metadata } of db.query("SELECT DISTINCT metadata FROM live_events WHERE trace_id=? AND metadata IS NOT NULL").iterate(runId) as Iterable<{ metadata: string }>) {
    let values: Record<string, unknown>;
    try { values = JSON.parse(metadata) as Record<string, unknown>; } catch { continue; /* Nothing readable was reported here. */ }
    for (const key of keys) { const id = values[key]; if (typeof id === "string" && id) yield id; }
  }
}

/**
 * Whether any step or live message names a turn or a conversation other than its own. An agent gets no event ID of its
 * own, because another trace with only that ID could hold more steps and nothing would connect it to this turn. A session
 * can belong to a framework, so it counts only when it is a conversation that was played here, whatever was deleted since.
 */
export function namesAnother(db: Database, runId: string, turnId: string, conversationId: string): boolean {
  const sessions = new Set<string>();
  for (const values of attributesOf(db, runId, ["runphantom", "traceloop.association", "conversation.id", "session.id"])) {
    const isOther = (own: string) => (id: unknown) => typeof id === "string" && id !== "" && id !== own;
    if ([replayRunIdOf(key => values[key]), ...EVENT_NAMES.map(key => values[key])].some(isOther(turnId)) || REPORTED.map(key => values[key]).some(isOther(conversationId))) return true;
    for (const id of SESSIONS.map(key => values[key])) if (typeof id === "string" && id !== conversationId) sessions.add(id);
  }
  for (const id of liveIds(db, runId, ["eventId", "event_id"])) if (id !== turnId) return true;
  for (const id of liveIds(db, runId, ["convoId"])) if (id !== conversationId) return true;
  return sessions.size > 0 && db.query("SELECT 1 FROM conversation_receipts WHERE id IN (SELECT value FROM json_each(?)) LIMIT 1").get(JSON.stringify([...sessions])) !== null;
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
 * `carriers` are more runs known to have named this conversation or one of its turns. They matter only to a pass, because
 * any other result already says that something is missing.
 */
export function brokenEvidence(db: Database, conversationId: string, evidence: readonly TurnEvidence[], carriers: readonly string[] = [], passed = true): Map<string, string | null> {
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
  if (passed && last && !broken.get(last.turnId)) {
    const seen = (db.query("SELECT id FROM runs WHERE convo_id=? LIMIT ?").all(conversationId, evidence.length + 1) as Array<{ id: string }>).map(run => run.id);
    if ([...seen, ...carriers].some(id => !known.has(id))) broken.set(last.turnId, UNKNOWN_TRACE);
  }
  return broken;
}
