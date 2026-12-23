import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { isCallId } from "../call-id";
import { readRows } from "../db/read-rows";
import { idText, replayRunIdsOf } from "../parse";
import { getReplayTraces } from "../replay-map";

/** What a turn's verdict was based on. */
export interface TurnEvidence {
  turnId: string; runId: string; digest: string;
  /** The event ID of the agent's own that its steps carry. Another trace with it holds more steps of this turn. */
  eventId?: string;
}
export const LATE_STEPS = "New steps arrived after this turn was checked. Play the conversation again.";
const SHARED_EVENT = "Another trace has the same event ID of the agent's own as this turn, so some steps may be missing. Change the agent to use a new event ID for every turn, then play the conversation again.";
const SECOND_TRACE = "Another trace claimed this turn after it was checked. Play the conversation again.";
const UNKNOWN_TRACE = "This conversation has another trace that is not part of any turn, so some steps may be missing. Put all steps of a turn in one trace.";

const EVENT_NAMES = ["runphantom.event.id", "ai.telemetry.metadata.runphantom.eventId", "traceloop.association.properties.event_id"];
/** Only steps whose text holds one of these words are read, because a trace can have thousands. */
function* attributesOf(db: Database, runId: string, words: readonly string[]): Generator<Record<string, unknown>> {
  for (const { attributes } of readRows<{ attributes: string }>(db, `SELECT attributes FROM spans WHERE run_id=? AND (${words.map(() => "instr(attributes,?)").join(" OR ")})`, runId, ...words)) {
    try { yield JSON.parse(attributes) as Record<string, unknown>; } catch { /* Nothing readable was reported here. */ }
  }
}
const idsIn = (values: Record<string, unknown>, keys: readonly string[]): string[] => keys.flatMap(key => idText(values[key]) ?? []);
/**
 * OTEL_RESOURCE_ATTRIBUTES gives every step of a process one event ID, so it says nothing about a turn when the agent
 * runs there, which is where the steps come from that name the turn. The ID of only a worker can be that of another turn.
 */
function processEvents(db: Database, runId: string, turnId: string): Set<string> {
  return new Set((db.query(`SELECT coalesce(json_extract(a.value,'$.value.stringValue'),json_extract(a.value,'$.value.intValue')) id
    FROM spans s,json_each(s.otlp_evidence,'$.resource.attributes') a WHERE s.run_id=? AND json_valid(s.otlp_evidence) AND json_extract(a.value,'$.key')='runphantom.event.id' AND instr(s.attributes,?)
    GROUP BY 1 HAVING count(DISTINCT s.id)=(SELECT count(*) FROM spans WHERE run_id=? AND instr(attributes,?))`).all(runId, turnId, runId, turnId) as Array<{ id: unknown }>).flatMap(row => idText(row.id) ?? []));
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
  for (const values of attributesOf(db, runId, ["runphantom.conversation.id", "runphantom.convoId", "traceloop.association"])) for (const id of idsIn(values, REPORTED)) reported.add(id);
  if (reported.size) return reported.size === 1 ? [...reported][0] : null;
  return (db.query("SELECT convo_id conversation FROM runs WHERE id=?").get(runId) as { conversation: string | null } | null)?.conversation ?? null;
}

/** Every conversation and turn that any step or live message of this trace names. The run itself keeps only one of each. */
export function idsNamedIn(db: Database, runId: string): Set<string> {
  const run = db.query("SELECT event_id turn,convo_id conversation FROM runs WHERE id=?").get(runId) as { turn: string | null; conversation: string | null } | null;
  const ids = new Set<string>([run?.turn, run?.conversation].filter(id => !!id) as string[]);
  for (const values of attributesOf(db, runId, ["runphantom", "traceloop.association", "conversation.id", "session.id"])) {
    for (const id of [...idsIn(values, [...REPORTED, ...SESSIONS, ...EVENT_NAMES]), ...replayRunIdsOf(key => values[key])]) ids.add(id);
  }
  for (const id of liveIds(db, runId, [...LIVE_TURNS, "convoId", ...LIVE_SESSIONS])) ids.add(id);
  return ids;
}
const LIVE_EVENTS = ["eventId", "event_id"], LIVE_TURNS = [...LIVE_EVENTS, "replayRunId"], LIVE_SESSIONS = ["convo_id", "conversationId"];
function* liveIds(db: Database, runId: string, keys: readonly string[]): Generator<string> {
  for (const { metadata } of readRows<{ metadata: string }>(db, "SELECT DISTINCT metadata FROM live_events WHERE trace_id=? AND metadata IS NOT NULL", runId)) {
    let values: Record<string, unknown>;
    try { values = JSON.parse(metadata) as Record<string, unknown>; } catch { continue; /* Nothing readable was reported here. */ }
    yield* idsIn(values, keys);
  }
}

/**
 * Null when any step or live message names a turn or a conversation other than its own. An agent may use one event ID of
 * its own for all steps of a turn, when a step with it also reports the received ID as the replay ID. A session can
 * belong to a framework, so it counts only when it is a conversation that was played here.
 */
export function ownNames(db: Database, runId: string, turnId: string, conversationId: string): { eventId?: string } | null {
  const sessions = new Set<string>(), events = new Set<string>(), own = new Set<string>(), ofProcess = processEvents(db, runId, turnId);
  const isOther = (id: string) => id !== conversationId;
  for (const values of attributesOf(db, runId, ["runphantom", "traceloop.association", "conversation.id", "session.id"])) {
    const replays = [...replayRunIdsOf(key => values[key])];
    if (replays.some(id => id !== turnId) || idsIn(values, REPORTED).some(isOther)) return null;
    for (const id of idsIn(values, EVENT_NAMES)) if (id !== turnId) (ofProcess.has(id) ? sessions : replays.length ? own : events).add(id);
    for (const id of idsIn(values, SESSIONS)) sessions.add(id);
  }
  for (const id of liveIds(db, runId, LIVE_EVENTS)) if (id !== turnId) events.add(id);
  for (const id of liveIds(db, runId, ["replayRunId"])) if (id !== turnId) return null;
  for (const id of liveIds(db, runId, ["convoId"])) if (isOther(id)) return null;
  for (const id of liveIds(db, runId, LIVE_SESSIONS)) sessions.add(id);
  // Two IDs on the steps of one turn would let a step of another turn hide behind the second.
  if (own.size > 1 || [...events].some(id => !own.has(id)) || wasGiven(db, [...sessions, ...own].filter(id => id !== turnId && isOther(id)))) return null;
  const [eventId] = own;
  return eventId === undefined ? {} : { eventId };
}
/** Every event and replay ID on one step. */
export const callsNamedOn = (values: Record<string, unknown>): string[] => [...idsIn(values, EVENT_NAMES), ...replayRunIdsOf(key => values[key])];
/**
 * Whether a step of this trace belongs to another call of an agent. An event ID can be the agent's own, so it counts only
 * when it was given to another call. The conversation can be the one that a case was made from, so it says nothing.
 * `echoed` are the IDs of a run that is replayed, because an agent may report them again. `ownReplays` is for an agent
 * that was given no replay ID.
 */
export function namesAnotherCall(db: Database, runId: string, callId: string, { echoed, ownReplays = false }: { echoed?: ReadonlySet<string>; ownReplays?: boolean } = {}): boolean {
  const own = new Set<string>();
  for (const values of attributesOf(db, runId, ["runphantom", "traceloop.association"])) {
    const named = [...replayRunIdsOf(key => values[key])], replays = named.filter(id => id !== callId);
    if (replays.length && !ownReplays) return true;
    // A step that names this call as well belongs to it, whatever event ID its agent has kept.
    if (named.includes(callId)) continue;
    for (const id of [...replays, ...idsIn(values, EVENT_NAMES)]) if (id !== callId && !echoed?.has(id)) own.add(id);
  }
  return wasGiven(db, [...own]);
}
/** Whether an agent received one of these IDs for a call or a conversation. */
function wasGiven(db: Database, ids: readonly string[], transcripts = true): boolean {
  // Every ID that was ever given out has this form.
  const shaped = ids.filter(id => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)), given = JSON.stringify(shaped);
  if (!shaped.length) return false;
  if (shaped.some(isCallId)) return true;
  // Receipts are kept for good. What an older version gave out is known only while its call or transcript is stored.
  return db.query("SELECT 1 FROM conversation_receipts WHERE id IN (SELECT value FROM json_each(?)) LIMIT 1").get(given) !== null
    || db.query("SELECT 1 FROM dataset_execution_attempts WHERE attempt_id IN (SELECT value FROM json_each(?)) LIMIT 1").get(given) !== null
    || transcripts && db.query(`SELECT 1 FROM (SELECT json_extract(record,'$.run.conversationId') id FROM conversation_content
      UNION ALL SELECT json_extract(t.value,'$.turnId') FROM conversation_content c,json_each(c.record,'$.run.turns') t) WHERE id IN (SELECT value FROM json_each(?)) LIMIT 1`).get(given) !== null;
}
/** SQLite writes the arrival, from a clock that is less exact than `Date.now()`. A trace can seem to have come before a conversation that it belongs to. */
const CLOCK_MARGIN_MS = 1_000;
/** Whether another trace has this event ID, on the run itself or on any step that arrived since the conversation began. */
export function isSharedEvent(db: Database, eventId: string, runId: string, since: number): boolean {
  if (db.query("SELECT 1 FROM runs WHERE event_id=? AND id<>? LIMIT 1").get(eventId, runId) !== null) return true;
  return (db.query("SELECT run_id id FROM run_arrivals WHERE last_at>=? AND run_id<>?").all(since - CLOCK_MARGIN_MS, runId) as Array<{ id: string }>).some(({ id }) => idsNamedIn(db, id).has(eventId));
}

/** A live message is no step, so it does not change what was checked. It can still say that the trace belongs elsewhere. */
function liveNamesAnother(db: Database, { runId, turnId, eventId }: TurnEvidence, conversationId: string): boolean {
  for (const id of liveIds(db, runId, LIVE_TURNS)) if (id !== turnId && id !== eventId) return true;
  for (const id of liveIds(db, runId, ["convoId"])) if (id !== conversationId) return true;
  // Asked for every saved result in a list, so it does not read all transcripts.
  return wasGiven(db, [...liveIds(db, runId, LIVE_SESSIONS)].filter(id => id !== turnId && id !== conversationId), false);
}

const digests = new WeakMap<Database, Map<string, { version: string; digest: string }>>();
const MAX_DIGESTS = 5_000;

/**
 * Covers everything a check can read. Sending the same step again unchanged leaves it as it was. Null when the run is gone.
 * Every list of conversations asks for all of their turns, so a run is read again only after it was written.
 */
export function traceDigest(db: Database, runId: string): string | null {
  const run = db.query("SELECT r.convo_id conversation,a.writes,a.first_at firstAt,a.last_at lastAt FROM runs r LEFT JOIN run_arrivals a ON a.run_id=r.id WHERE r.id=?").get(runId) as { conversation: string | null; writes: number | null; firstAt: number | null; lastAt: number | null } | null;
  if (!run) return null;
  let known = digests.get(db);
  if (!known) digests.set(db, known = new Map());
  const version = JSON.stringify(run), hit = known.get(runId);
  if (run.writes !== null && hit?.version === version) return hit.digest;
  const digest = readDigest(db, runId);
  known.delete(runId);
  // What an open transaction wrote can still be undone, and the next write would get the same number.
  if (run.writes !== null && !db.inTransaction) {
    if (known.size >= MAX_DIGESTS) known.delete(known.keys().next().value!);
    known.set(runId, { version, digest });
  }
  return digest;
}
function readDigest(db: Database, runId: string): string {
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
  for (const item of evidence) {
    const { turnId, runId, digest, eventId } = item;
    const named = (id: string) => db.query("SELECT 1 FROM runs WHERE event_id=? AND id<>? LIMIT 1").get(id, runId) !== null;
    const others = named(turnId) || getReplayTraces(turnId).some(id => id !== runId);
    const current = traceDigest(db, runId);
    if (others) broken.set(turnId, SECOND_TRACE);
    else if (eventId !== undefined && named(eventId)) broken.set(turnId, SHARED_EVENT);
    else if (current === null) broken.set(turnId, null);
    else if (current !== digest || liveNamesAnother(db, item, conversationId)) broken.set(turnId, LATE_STEPS);
  }
  // Every play has a new conversation ID, so any other trace that carries it holds steps that no turn was checked for.
  const last = evidence.at(-1);
  if (passed && last && !broken.get(last.turnId)) {
    const seen = (db.query("SELECT id FROM runs WHERE convo_id=? LIMIT ?").all(conversationId, evidence.length + 1) as Array<{ id: string }>).map(run => run.id);
    if ([...seen, ...carriers].some(id => !known.has(id))) broken.set(last.turnId, UNKNOWN_TRACE);
  }
  return broken;
}
