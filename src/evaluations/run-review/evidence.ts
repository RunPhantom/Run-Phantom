import { getDrizzleDb } from "../../db";
import { deriveRunStatus, runErrorEvidenceFromSpans, type RunStatusSummary } from "../../run-status";
import { outputCompletionEvidence, type OutputCompletion } from "../../spans/completion";
import { parseJsonOrRaw } from "../../spans/adapters/helpers";
import { normalizeStoredSpan } from "../../spans/normalize";
import { captureCompletion } from "../../spans/normalized";
import { recordedEnd } from "../../step-time";
import { groupBy } from "../checks/tool-evidence";
import { loadSnapshot } from "../loader";
import type { Snapshot } from "../protocol";
import { parseId } from "../validation-primitives";
import { readExchange, readTools, unwrapResult, type Exchange } from "./conversation";
import { canonical } from "./canonical";
import { partialFailure, reportedFailure, type Failure, type PartialFailure } from "./outcome";

const MB = 1024 * 1024;
/** A conversation is repeated in every model call, so it often passes the limit of a snapshot. These are larger, and still bounded. */
const MAX_CALL_BYTES = MB, MAX_TOOL_BYTES = 256 * 1024, MAX_TOTAL_BYTES = 24 * MB;

export interface ReviewCall {
  spanId: string; name: string;
  args: unknown; argsKnown: boolean;
  result: unknown; resultKnown: boolean;
  failure: string | null;
  /** The answer reads like an error, and may be the very text that the tool was asked for. */
  doubtful: string | null;
  partial: PartialFailure | null;
  /** The step itself is marked as failed. */
  hard: boolean;
  /** Order in which the calls began. */
  at: number;
  startedAt: number | null; endedAt: number | null;
  /** The model's request in the conversation, when it was found. */
  request: string | null;
  nested: boolean;
  /** This step ran inside another tool step that worked. */
  absorbed: boolean;
  /** The same call was recorded twice: a framework step around a client step. */
  copy: boolean;
  /** Another step carries the same call ID at the same time, so this may be one call or two. */
  twice?: true;
  /** The step of the nearest agent or tool that this call ran in. Missing when it ran in none. */
  agent?: string;
  /** Made in an earlier turn. It explains the reply and is no part of this run. */
  prior: boolean;
}
export interface PendingRequest {
  spanId: string; name: string | null;
  /** `ignored`: the model was called again without an answer. `last`: nothing follows the request. `unclear`: later calls cannot be read. */
  state: "ignored" | "last" | "unclear";
}
export interface ModelCall { spanId: string; failed: string | null; exchange: Exchange; startedAt: number | null; endedAt: number | null;
  /** The step around another recorded model call. It stands for no request of its own. */
  outer?: true }
export interface ReviewEvidence {
  snapshot: Snapshot; updatedAt: number; status: RunStatusSummary; hasAgentRoot: boolean;
  calls: ReviewCall[]; pending: PendingRequest[]; modelCalls: ModelCall[];
  /** The model call that wrote the reply, when it is known. */
  author: ModelCall | null;
  completion: OutputCompletion;
  rootError: { spanId: string; message: string | null } | null;
  /** Something needed for a complete picture was too large or unreadable. */
  unreadable: { calls: number; modelCalls: number };
  /** Tool steps whose request is in no recorded model call, so that model call is missing from the trace. */
  unasked: ReviewCall[];
}

/** What a link to a step says. A call that is only known from messages leads to the model call that holds it. */
export function namedSteps({ calls, modelCalls, snapshot }: Pick<ReviewEvidence, "calls" | "modelCalls" | "snapshot">, spanIds: readonly string[], limit: number): Array<{ spanId: string; name: string }> {
  const model = new Set(modelCalls.map(call => call.spanId));
  const name = (spanId: string): string => {
    if (spanId === snapshot.output.spanId) return "reply";
    if (model.has(spanId)) return "model call";
    const call = calls.find(item => item.spanId === spanId), same = calls.filter(item => item.name === call?.name);
    return !call ? "whole run" : same.length > 1 ? `${call.name}, call ${same.indexOf(call) + 1}` : call.name;
  };
  return [...new Set(spanIds)].slice(0, limit).map(spanId => ({ spanId, name: name(spanId) }));
}

interface Row {
  id: string; run_id: string; parent_span_id: string | null; name: string; span_type: string | null; status: string | null;
  start_time_ms: number | null; end_time_ms: number | null; input_payload: string | null; output_payload: string | null; attributes: string | null; lost: number;
}
const CALL_IDS = ["ai.toolCall.id", "gen_ai.tool.call.id", "tool_call.id", "lk.function_tool.id"];
const byStart = (a: Row, b: Row) => (a.start_time_ms ?? Infinity) - (b.start_time_ms ?? Infinity) || (recordedEnd(a) ?? Infinity) - (recordedEnd(b) ?? Infinity);

function attributesOf(row: Row): Record<string, unknown> {
  const parsed = parseJsonOrRaw(row.attributes ?? undefined);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}
/** What the tool's own answer says, with and without its wrapping. */
function readOutcome(tool: string, raw: unknown): Pick<ReviewCall, "failure" | "doubtful" | "partial"> {
  const plain = unwrapResult(raw), failure: Failure | null = reportedFailure(tool, raw) ?? reportedFailure(tool, plain);
  return { failure: failure?.sure ? failure.message : null, doubtful: failure && !failure.sure ? failure.message : null, partial: failure ? null : partialFailure(tool, plain) };
}
function spanFailure(row: Row, attributes: Record<string, unknown>, tool: string | null, result: unknown): string | null {
  const reported = tool === null ? null : (found => found.failure ?? (row.status === "ERROR" ? found.doubtful : null))(readOutcome(tool, result));
  if (reported !== null || row.status !== "ERROR") return reported;
  const message = attributes["otel.status.message"] ?? attributes["error.message"] ?? attributes["exception.message"] ?? attributes["error.type"];
  return typeof message === "string" && message.trim() ? message.trim() : typeof result === "string" && result.trim() ? result.trim() : "The step ended with an error";
}

/** Reads one run in one transaction, so that the snapshot and the messages describe the same moment. */
export function loadReviewEvidence(runId: string, now = Date.now()): ReviewEvidence {
  parseId(runId);
  const db = getDrizzleDb(), sql = db.$client;
  return db.transaction(() => {
    const snapshot = loadSnapshot(runId);
    const run = sql.query(`SELECT last_updated_at, finished, CASE WHEN length(CAST(metadata AS BLOB)) <= 65536 THEN metadata ELSE NULL END AS metadata
      FROM runs_with_hints WHERE id = ?`).get(runId) as { last_updated_at: number; finished: number | null; metadata: string | null };
    const limit = `CASE WHEN span_type = 'LLM_GENERATION' THEN ${MAX_CALL_BYTES} WHEN span_type = 'TOOL_CALL' THEN ${MAX_TOOL_BYTES} ELSE 65536 END`;
    const size = (column: string) => `COALESCE(length(CAST(${column} AS BLOB)), 0)`;
    const total = (sql.query(`SELECT COALESCE(SUM(min(${size("input_payload")}, ${limit}) + min(${size("output_payload")}, ${limit}) + min(${size("attributes")}, ${limit})), 0) AS bytes FROM spans WHERE run_id = ?`).get(runId) as { bytes: number }).bytes;
    // Past the total, only text that a snapshot would keep as well is read.
    const cap = total > MAX_TOTAL_BYTES ? "16384" : limit;
    const part = (column: string) => `CASE WHEN ${size(column)} <= ${cap} THEN ${column} ELSE NULL END AS ${column}`;
    const rows = (sql.query(`SELECT id, run_id, parent_span_id, substr(name, 1, 4096) AS name, span_type, status, start_time_ms, end_time_ms, ${part("input_payload")}, ${part("output_payload")}, ${part("attributes")},
      (${["input_payload", "output_payload", "attributes"].map(column => `${size(column)} > ${cap}`).join(" OR ")}) AS lost FROM spans WHERE run_id = ?`).all(runId) as Row[]).sort(byStart);
    return assemble(snapshot, run, rows, now);
  });
}

function assemble(snapshot: Snapshot, run: { last_updated_at: number; finished: number | null; metadata: string | null }, rows: Row[], now: number): ReviewEvidence {
  const byId = new Map(rows.map(row => [row.id, row]));
  const under = new Map<string, { tool: boolean; subagent: boolean }>();
  const place = (row: Row): { tool: boolean; subagent: boolean } => {
    const seen = new Set([row.id]), found = { tool: false, subagent: false };
    for (let parent = row.parent_span_id ? byId.get(row.parent_span_id) : undefined; parent && !seen.has(parent.id); parent = parent.parent_span_id ? byId.get(parent.parent_span_id) : undefined) {
      seen.add(parent.id);
      found.tool ||= parent.span_type === "TOOL_CALL";
      found.subagent ||= parent.name === "agent.subagent";
    }
    return found;
  };
  for (const row of rows) under.set(row.id, place(row));

  const unreadable = { calls: 0, modelCalls: 0 }, calls: ReviewCall[] = [], ids = new Map<ReviewCall, string>(), modelCalls: ModelCall[] = [], completions = new Map<string, OutputCompletion>(), agents = new Set<string>();
  let captureUnclear = false, rootError: ReviewEvidence["rootError"] = null;
  for (const row of rows) {
    const attributes = attributesOf(row), nested = under.get(row.id)!;
    if (row.span_type === "AGENT_ROOT" || row.span_type === "TOOL_CALL" || row.name === "agent.subagent" || attributes["runphantom.agent.role"] === "subagent" || attributes["runphantom.agent.parent_id"] || attributes["traceloop.span.kind"] === "agent") agents.add(row.id);
    let match: ReturnType<typeof normalizeStoredSpan> | null = null;
    try { match = normalizeStoredSpan(row); } catch { /* The stored text stays usable without the typed view. */ }
    const normalized = match?.normalized;
    captureUnclear ||= !row.parent_span_id && captureCompletion(normalized?.capture) === "unavailable";
    completions.set(row.id, outputCompletionEvidence(row.attributes));
    if (!row.parent_span_id && row.status === "ERROR" && !rootError) rootError = { spanId: row.id, message: spanFailure(row, attributes, null, row.output_payload) };
    if (row.span_type === "TOOL_CALL") {
      const name = normalized?.kind === "tool" ? normalized.name : row.name;
      const input = row.input_payload ?? match?.inputPayload ?? null, output = row.output_payload ?? match?.outputPayload ?? null;
      const raw = output === null ? undefined : parseJsonOrRaw(output), result = unwrapResult(raw);
      if (row.lost) unreadable.calls++;
      const failure = spanFailure(row, attributes, name, raw) ?? (normalized?.kind === "tool" && normalized.resultIsError ? "The tool reported an error" : null);
      const call: ReviewCall = { spanId: row.id, name, args: input === null ? undefined : parseJsonOrRaw(input), argsKnown: input !== null, result, resultKnown: output !== null, ...readOutcome(name, raw), failure,
        at: calls.length, startedAt: row.start_time_ms, endedAt: recordedEnd(row), request: null, nested: nested.tool || nested.subagent, absorbed: false, copy: false, hard: row.status === "ERROR", prior: false };
      calls.push(call);
      const id = CALL_IDS.map(key => attributes[key]).find((value): value is string => typeof value === "string" && !!value);
      if (id) ids.set(call, id);
    } else if (row.span_type === "LLM_GENERATION" && !nested.tool && !nested.subagent && row.name !== "agent.subagent") {
      if (row.lost) unreadable.modelCalls++;
      modelCalls.push({ spanId: row.id, exchange: readExchange(attributes, { input: row.input_payload, output: row.output_payload }), startedAt: row.start_time_ms, endedAt: recordedEnd(row),
        failed: spanFailure(row, attributes, null, null) });
    }
  }
  const above = function* (spanId: string): Generator<string> {
    const seen = new Set([spanId]);
    for (let parent = byId.get(spanId)?.parent_span_id; parent && !seen.has(parent); parent = byId.get(parent)?.parent_span_id) { seen.add(parent); yield parent; }
  };
  // Many SDKs record no tools with a model call. The agent step around it can list them.
  const listed = new Map<string, ReturnType<typeof readTools>>(), listOf = (spanId: string) => listed.get(spanId) ?? listed.set(spanId, readTools(attributesOf(byId.get(spanId)!))).get(spanId)!;
  for (const call of modelCalls) if (!call.exchange.tools.length) for (const parent of above(call.spanId)) if (byId.has(parent) && listOf(parent).length) { call.exchange.tools = listOf(parent); break; }
  const inner = new Set(modelCalls.flatMap(call => [...above(call.spanId)]));
  for (const call of modelCalls) if (inner.has(call.spanId)) call.outer = true;
  const unasked = unreadable.modelCalls ? [] : findUnasked(modelCalls, calls, ids);
  const { pending, fromMessages } = joinRequests(modelCalls, calls, ids);
  if (fromMessages.length) {
    calls.push(...fromMessages);
    const order = new Map(rows.map((row, index) => [row.id, index]));
    // A request found only in messages begins after the model call that made it.
    calls.sort((a, b) => order.get(a.spanId)! - order.get(b.spanId)! || a.at - b.at);
    calls.forEach((call, index) => { call.at = index; });
  }
  for (const call of calls) call.agent = [...above(call.spanId)].find(parent => agents.has(parent));
  const bySpan = new Map(calls.map(call => [call.spanId, call]));
  for (const call of calls) if (call.nested) for (const parent of above(call.spanId)) {
    const outer = bySpan.get(parent);
    if (!outer) continue;
    call.absorbed ||= outer.failure === null;
    call.copy ||= outer.name === call.name && sameInput(outer.args, call.args);
  }
  // Two tracing libraries can write a step each for one call. One step is kept, and it gets everything that only the others hold.
  const copies = groupBy(snapshot.tools.filter(tool => tool.sameCallAs !== undefined), tool => tool.sameCallAs!);
  for (const [first, others] of copies) {
    const group = [first, ...others.map(tool => tool.spanId)].flatMap(id => bySpan.get(id) ?? []).filter(call => !call.copy);
    // Steps with different inputs are calls of their own, whatever their ID says. A step without its input can belong to any of them.
    const same: ReviewCall[][] = [];
    for (const call of [...group.filter(item => item.argsKnown), ...group.filter(item => !item.argsKnown)]) {
      const known = same.find(([one]) => !one.argsKnown || !call.argsKnown || sameInput(one.args, call.args));
      if (known) known.push(call); else same.push([call]);
    }
    for (const steps of same) if (steps.length > 1) mergeSteps(steps);
  }
  const written = snapshot.output.spanId, author = modelCalls.find(call => call.spanId === written) ?? modelCalls.at(-1) ?? null;
  const spans = runErrorEvidenceFromSpans(rows);
  return {
    snapshot, updatedAt: run.last_updated_at, calls, pending, modelCalls, author, unreadable, unasked, rootError,
    hasAgentRoot: rows.some(row => row.span_type === "AGENT_ROOT" && !row.parent_span_id),
    completion: written ? completions.get(written) ?? "unconfirmed" : "unconfirmed",
    status: deriveRunStatus({ last_updated_at: run.last_updated_at, finished: run.finished, metadata: run.metadata, span_count: rows.length, ...spans, ...(captureUnclear ? { capture_completion: "unavailable" as const } : {}) }, now),
  };
}

const sameInput = (a: unknown, b: unknown) => canonical(a) === canonical(b);

/** Everything that any of the steps states about one call ends up on the step that states the most. */
function mergeSteps(steps: readonly ReviewCall[]): void {
  const said = (call: ReviewCall) => [call.failure !== null, call.partial !== null, call.doubtful !== null, call.argsKnown, call.resultKnown].reduce((sum, known, index) => sum + (known ? 2 ** (4 - index) : 0), 0);
  const kept = steps.reduce((best, call) => said(call) > said(best) ? call : best);
  kept.twice = true;
  for (const call of steps) if (call !== kept) {
    if (!kept.argsKnown && call.argsKnown) { kept.args = call.args; kept.argsKnown = true; }
    if (!kept.resultKnown && call.resultKnown) { kept.result = call.result; kept.resultKnown = true; }
    kept.failure ??= call.failure; kept.partial ??= call.partial; kept.doubtful ??= call.doubtful; kept.hard ||= call.hard;
    call.copy = true;
  }
}

/** What the IDs of one model provider have in common, such as `call_` and 29 characters. Code makes UUIDs as well, so they say nothing. */
const kindOfId = (id: string) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-/i.test(id) ? null : `${/^[a-z]+(?:[_-][a-z]+)*[_-]/i.exec(id)?.[0] ?? ""} ${/^\D*\d{1,6}$/.test(id) ? "counted" : id.length}`;
/**
 * Tool steps that a model must have asked for, although no recorded model call did. A step that code started, or that a second
 * tracing library copied, has another kind of ID. Where a recorded output may have lost its requests, nothing is concluded. A
 * tool that no recorded model call offers belongs to an agent without a trace.
 */
function findUnasked(modelCalls: readonly ModelCall[], calls: readonly ReviewCall[], ids: ReadonlyMap<ReviewCall, string>): ReviewCall[] {
  const idOf = (key: string) => key.slice(0, key.lastIndexOf("#")), own = calls.filter(call => !call.nested && ids.has(call)), ran = new Set(own.map(call => ids.get(call)!));
  const requests = modelCalls.map(({ exchange }) => exchange.output.flatMap(part => part.type === "request" ? [{ id: idOf(part.key), name: part.name }] : []));
  if (modelCalls.some(({ exchange }) => !exchange.output.length)) return [];
  const asked = new Set(requests.flat().map(request => request.id)), matched = [...asked].filter(id => ran.has(id));
  // The tool did run for this request, under an ID that the output does not have.
  const kinds = new Set(matched.map(kindOfId)), beside = new Set<string>(), otherId = new Set(requests.flat().flatMap(request => ran.has(request.id) ? [] : [request.name]));
  // A later input shows two requests side by side, of which the output kept only one.
  for (const { exchange } of modelCalls) {
    let group: string[] = [];
    for (const part of [...exchange.input ?? [], null]) {
      if (part?.type === "request") group.push(idOf(part.key));
      else { if (group.some(id => asked.has(id))) for (const id of group) beside.add(id); group = []; }
    }
  }
  return own.filter(call => {
    const id = ids.get(call)!, kind = kindOfId(id), { startedAt } = call;
    if (startedAt === null || kind === null || asked.has(id) || beside.has(id) || !kinds.has(kind) || otherId.has(call.name)) return false;
    const earlier = modelCalls.flatMap((model, index) => model.startedAt !== null && model.startedAt < startedAt ? [{ ...model, asks: requests[index].length > 0, at: model.startedAt }] : []);
    // Some libraries record the text of a streamed answer and not the request beside it.
    if (!earlier.reduce<(typeof earlier)[number] | null>((last, model) => last && last.at > model.at ? last : model, null)?.asks) return false;
    // What a model call was already given, such as a call that a person approved, was asked for in an earlier trace.
    return !earlier.some(({ exchange }) => exchange.input?.some(part => part.type === "request" && idOf(part.key) === id))
      && earlier.some(({ exchange }) => exchange.tools.some(tool => tool.name === call.name));
  });
}

/** Pairs what the model asked for with the steps that ran. A tool without a step of its own may still have its answer in the next model call. */
function joinRequests(modelCalls: readonly ModelCall[], calls: readonly ReviewCall[], ids: ReadonlyMap<ReviewCall, string>) {
  interface Asked { key: string; name: string | null; args: unknown; spanId: string; index: number; answer: { value: unknown; failed: boolean } | null; seenLater: boolean }
  const asked = new Map<string, Asked>();
  modelCalls.forEach(({ spanId, exchange }, index) => {
    for (const part of exchange.input ?? []) {
      if (part.type === "request") {
        const known = asked.get(part.key);
        if (known) known.seenLater ||= known.index < index;
        // It was made before this trace began, or by a call whose output was not recorded.
        else asked.set(part.key, { key: part.key, name: part.name, args: part.args, spanId: modelCalls[Math.max(0, index - 1)].spanId, index: index - 1, answer: null, seenLater: true });
      } else if (part.type === "result" && part.key !== null) {
        const known = asked.get(part.key);
        if (known) known.answer ??= { value: part.value, failed: part.failed };
      }
    }
    for (const part of exchange.output) if (part.type === "request" && !asked.has(part.key)) asked.set(part.key, { key: part.key, name: part.name, args: part.args, spanId, index, answer: null, seenLater: false });
  });
  // A call belongs to an earlier turn when the user spoke after it. Where only the last model call of a run was recorded, its
  // messages hold calls of this very turn.
  const first = modelCalls.find(call => call.exchange.input?.length)?.exchange.input ?? [];
  const lastWord = first.reduce((found, part, index) => part.type === "text" && part.role === "user" ? index : found, 0);
  const earlier = new Set(first.slice(0, lastWord).flatMap(part => part.type === "request" ? [part.key] : []));
  const free = new Set(calls.filter(call => !call.nested)), waiting = [...asked.values()];
  const pair = (matches: (call: ReviewCall, request: Asked) => boolean) => {
    for (const request of [...waiting]) for (const call of free) if (matches(call, request)) {
      call.request = request.key;
      if (!call.resultKnown && request.answer) { call.result = request.answer.value; call.resultKnown = true; const read = readOutcome(call.name, request.answer.value); call.failure ??= read.failure ?? (request.answer.failed ? read.doubtful ?? "The tool reported an error" : null); call.doubtful ??= read.doubtful; call.partial ??= read.partial; }
      if (!call.argsKnown && request.args !== null) { call.args = request.args; call.argsKnown = true; }
      free.delete(call); waiting.splice(waiting.indexOf(request), 1);
      break;
    }
  };
  pair((call, request) => ids.has(call) && request.key.startsWith(`${ids.get(call)}#`));
  pair((call, request) => !ids.has(call) && request.name === call.name && !earlier.has(request.key));
  // Some frameworks give the step an ID of their own.
  pair((call, request) => request.name === call.name && !earlier.has(request.key) && call.argsKnown && sameInput(call.args, request.args));
  const endOf = (request: Asked) => modelCalls[Math.max(0, request.index)].endedAt;
  const fromMessages: ReviewCall[] = [], pending: PendingRequest[] = [];
  for (const request of waiting) {
    if (request.answer) {
      const name = request.name ?? "unnamed tool", { value, failed } = request.answer;
      fromMessages.push({ spanId: request.spanId, name, args: request.args, argsKnown: request.args !== null, result: value, resultKnown: value !== undefined && value !== null,
        ...readOutcome(name, value), ...(failed ? { failure: readOutcome(name, value).failure ?? readOutcome(name, value).doubtful ?? "The tool reported an error" } : {}), at: calls.length + fromMessages.length, startedAt: endOf(request), endedAt: endOf(request), request: request.key, nested: false, absorbed: false, copy: false, hard: false, prior: earlier.has(request.key) });
    } else if (!earlier.has(request.key)) {
      const later = modelCalls.slice(request.index + 1);
      pending.push({ spanId: request.spanId, name: request.name, state: request.seenLater ? "ignored" : later.length ? "unclear" : "last" });
    }
  }
  return { pending, fromMessages };
}
