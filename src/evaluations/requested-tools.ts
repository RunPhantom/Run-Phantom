import { isReplyless, onlyOtherAgentsAsked } from "./own-model-calls";
import { holdsWords } from "./empty-reply";
import { couldMean, lastWord } from "./tool-matching";
import { append, CUT_RESPONSE, holdsResponse, HIDDEN, isModelOperation, isReplyText, isResponseKey, namedTools, readToolRequests, statedRole, ToolNames, unmatched, type ModelEvents, type SpanRequests } from "./tool-requests";
import { callId, firstText, MAX_REQUESTS, object, parseWhole, type ToolRequest } from "./tool-response";

export interface ToolEvidenceSpan {
  id: string; type: string | null;
  /** Null when the attributes were withheld or malformed. */
  attributes: Record<string, unknown> | null;
  /** The stored response text. */
  output?: string | null;
  /** A marker replaced the stored response text. It matters only if the attributes do not list the whole response. */
  responseWithheld?: boolean;
  parent: string | null;
  started: number | null;
  /** The span ended with an error. */
  failed?: boolean;
  /** Null when the stored events were withheld. */
  events: ModelEvents | null;
  toolName: string;
  label: string;
  /** Ancestors in the same agent loop, so the walk stops at the first tool call. */
  enclosing: readonly string[];
  /** The span belongs to a tool or a subagent, so it says nothing about what the agent itself asked for. */
  delegated?: boolean;
}
export interface ToolGap {
  /** Tools the model requested, or may have requested, without a recorded run that provably belongs to the request. */
  names: string[];
  /** Names that a response states without a request that could be read. Only a check for one of them is in doubt. */
  mentions: string[];
  /** Why any other tool may be missing as well. Null means that only the named ones are in doubt. */
  unknown: "unnamed" | "unreadable" | "noModel" | "silent" | null;
  /** How many model calls have no recorded response content. */
  silent: number;
  /** No model call of the agent was recorded, so nothing shows which tools it requested. */
  noModel: boolean;
  /** Set when there are model calls, but only those of an agent with another name. */
  otherAgent?: true;
}

/** Attributes that state what a span is. A span without them that lost attributes can be a model response or a tool run. */
const ROLES = ["runphantom.span.kind", "openinference.span.kind", "traceloop.span.kind", "gen_ai.operation.name", "ai.operationId", "llm.request.type"];
/** An agent without framework spans can record its only model call on the root itself. */
const isRootCall = (attributes: Record<string, unknown>) => /^(?:chat|text_completion|generate_content)$/.test(String(attributes["gen_ai.operation.name"]))
  || isModelOperation(attributes) || /^ai\.(?:generate|stream)(?:Text|Object)\b/.test(String(attributes["ai.operationId"]));
/** Attributes that describe a model call. Any other output on a root is what the agent said in the end, which is no evidence of what the model answered. */
const OF_MODEL_CALL = /^(?:gen_ai|ai|llm|lk)\.|^(?:events|request_data|response_data)$|(?:^|[._])llm_response$/;
/** Whether a model call on the root recorded its answer. A failed agent may have asked for a tool first, so a failure explains nothing here. */
function rootAnswer({ type, attributes, events }: ToolEvidenceSpan): "recorded" | "silent" | null {
  if (type !== "AGENT_ROOT" || !attributes || !isRootCall(attributes)) return null;
  const own = Object.fromEntries(Object.entries(attributes).filter(([key]) => OF_MODEL_CALL.test(key)));
  return readToolRequests(own, events, true, new ToolNames(), null, false, false).silent ? "silent" : "recorded";
}
const outputTokens = ({ attributes }: ToolEvidenceSpan) => Number(TOKENS.map(key => attributes?.[key]).find(value => value !== undefined) ?? NaN);
/** A root around the other model calls states at most their tokens together. With more, it holds a call of its own whose answer is missing. */
const wroteMore = (root: ToolEvidenceSpan, readings: readonly Reading[]) =>
  outputTokens(root) > readings.reduce((total, { span, generation }) => generation && span !== root ? total + outputTokens(span) : total, 0);
const CALL_IDS = ["ai.toolCall.id", "gen_ai.tool.call.id", "tool_call.id", "lk.function_tool.id"];

type Reading = Pick<SpanRequests, "silent" | "full"> & { span: ToolEvidenceSpan; generation: boolean };
const EVENT_ID = "gcp.vertex.agent.event_id", INVOCATION_ID = "gcp.vertex.agent.invocation_id";
const INPUT_TOKENS = "gen_ai.usage.input_tokens", OUTPUT_TOKENS = "gen_ai.usage.output_tokens", FINISH_REASONS = "gen_ai.response.finish_reasons";
/** Whether both spans state the same value for each key. A key that one of them lacks counts only if it is `optional`. */
function agree(left: ToolEvidenceSpan, right: ToolEvidenceSpan, keys: readonly string[], optional = false): boolean {
  return keys.every(key => {
    const [one, other] = [left, right].map(span => span.attributes?.[key] ?? "").map(String);
    return one === other && one !== "" || optional && (one === "" || other === "");
  });
}
/** The record that Logfire writes once a streamed reply has ended. */
function isStreamRecord({ attributes }: ToolEvidenceSpan, request: string): boolean {
  return attributes?.duration !== undefined && (/^streaming response\b/.test(String(attributes["logfire.msg_template"])) || object(parseWhole(request)).stream === true);
}
const SCOPE = "otel.scope.name", RESPONSE_IDS = ["gen_ai.response.id", "ai.response.id", "llm.response.id"];
const responseId = ({ attributes }: ToolEvidenceSpan) => firstText(...RESPONSE_IDS.map(key => attributes?.[key]));
/**
 * Spans that state the same response id. An SDK that traces itself and the library that instruments it both describe
 * each call. Only spans of different libraries count: if one library states an id twice, side by side, the id is not
 * unique. Some local servers number their responses.
 */
function sameResponse(readings: readonly Reading[]): Reading[][] {
  const groups = new Map<string, Reading[]>();
  for (const reading of readings) {
    const id = reading.generation ? responseId(reading.span) : null;
    if (id && isUnique(id) && reading.span.attributes?.[SCOPE]) append(groups, id, [reading]);
  }
  return [...groups.values()].filter(group => {
    const scopes = new Map<unknown, ToolEvidenceSpan>();
    return group.length > 1 && group.every(({ span }) => {
      const scope = span.attributes![SCOPE], other = scopes.get(scope);
      scopes.set(scope, span);
      return !other || other.enclosing.includes(span.id) || span.enclosing.includes(other.id);
    }) && scopes.size > 1 && group.every(({ span }) => agree(span, group[0].span, [RESPONSE_MODEL], true));
  });
}
/**
 * Pieces of a model call that the exporter writes as spans beside it, as Mastra does for each chunk. They state no model,
 * input or usage of their own. They belong to the call only if it is the one model call at that place.
 */
function fragments(readings: readonly Reading[]): Reading[][] {
  const places = new Map<string, Reading[]>();
  for (const reading of readings) if (reading.generation) append(places, JSON.stringify([reading.span.parent, reading.span.attributes?.[SCOPE]]), [reading]);
  const isPiece = ({ span }: Reading) => !!span.attributes && !Object.keys(span.attributes).some(key => PART_OF_CALL.test(key));
  return [...places.values()].map(place => [...place.filter(reading => !isPiece(reading)), ...place.filter(isPiece)])
    .filter(place => place.length > 1 && !isPiece(place[0]) && isPiece(place[1]) && place[0].full && MODELS.some(key => place[0].span.attributes?.[key]));
}
const PART_OF_CALL = /(?:^|[._])(?:model(?:[._](?:name|id))?|prompt.*|input.*|output_messages.*|.*token.*|usage.*|finish_?reasons?|response|completion.*)$|response[._]id|operation\.(?:name|id)$|operationId$/i;
/** Some local servers use short numbers, such as `chatcmpl-123`. */
const isUnique = (id: string) => id.length >= 20 || /[A-Za-z0-9]{8}$/.test(id);
const RESPONSE_MODEL = "gen_ai.response.model", MODELS = [RESPONSE_MODEL, "gen_ai.request.model", "llm.model_name"], TOKENS = ["gen_ai.usage.output_tokens", "llm.token_count.completion"];
/**
 * Whether the only model call inside another library's span is the call of that span. The output of the span has to state
 * the response id, as that of LangChain does. LangChain leaves it out of streamed replies. Then the model and the number
 * of output tokens have to be the same.
 */
function isInner({ span: outer, full }: Reading, inner: ToolEvidenceSpan): boolean {
  const [left, right] = [outer, inner].map(({ attributes }) => attributes ?? {}), id = responseId(inner), own = responseId(outer);
  if (!full || !left[SCOPE] || !right[SCOPE] || left[SCOPE] === right[SCOPE] || own && own !== id || !agree(outer, inner, [RESPONSE_MODEL], true)) return false;
  const text = left["output.value"];
  if (id && isUnique(id) && typeof text === "string" && ['"id": ', '"id":'].some(key => text.includes(`${key}"${id}"`))) return true;
  const [tokens, others] = [left, right].map(from => TOKENS.map(key => from[key]).find(value => value !== undefined)), models = MODELS.map(key => left[key]);
  return Number(tokens) > 0 && Number(tokens) === Number(others) && MODELS.some(key => right[key] && models.includes(right[key]));
}
/**
 * Spans without a reply whose response is certain to be on another span. An SDK can describe one model call twice, but a
 * span nearby can also be another call, so both spans have to name the same one:
 *
 * - Google ADK puts the response on `call_llm` and the model call directly below it. Both state the id of one event.
 *   While a reply streams, ADK gives the outer span a new event id for each chunk. Then the only ADK call below it
 *   has to repeat the invocation, both token counts and the finish reason.
 * - Logfire ends the span of a streamed request before the reply arrives and writes a record beside it that repeats the
 *   request. Equal requests are told apart by their number only, so each of them needs a record.
 * - Two libraries can trace one call. Both state the id that the provider gave the response, or one span is the only
 *   model call inside the other.
 */
function answeredElsewhere(readings: readonly Reading[], groups: readonly Reading[][], pieces: readonly Reading[][]): Set<string> {
  const found = new Set(pieces.flatMap(([, ...rest]) => rest.map(({ span }) => span.id))), spans = new Map(readings.map(reading => [reading.span.id, reading]));
  for (const group of groups) for (const { silent, span } of group) if (silent && group.some(other => other.full && other.span.attributes![SCOPE] !== span.attributes![SCOPE])) found.add(span.id);
  const children = new Map<string, Reading[]>(), inside = new Map<string, Reading[]>(), streams = new Map<string, { requests: Reading[]; records: Reading[] }>();
  for (const reading of readings) {
    if (!reading.generation) continue;
    const { attributes, parent } = reading.span, request = attributes?.request_data;
    if (parent !== null) append(inside, parent, [reading]);
    if (parent !== null && attributes?.[EVENT_ID]) append(children, parent, [reading]);
    if (typeof request !== "string" || attributes?.["error.type"] !== undefined) continue;
    const key = JSON.stringify([parent, request, attributes?.["gen_ai.input.messages"] ?? null]), group = streams.get(key) ?? { requests: [], records: [] };
    streams.set(key, group);
    if (reading.silent) group.requests.push(reading); else if (reading.full && isStreamRecord(reading.span, request)) group.records.push(reading);
  }
  for (const [parent, [call, another]] of inside) {
    const outer = spans.get(parent);
    if (outer?.generation && !another && call.silent && isInner(outer, call.span)) found.add(call.span.id);
  }
  for (const [parent, calls] of children) {
    const outer = spans.get(parent);
    if (!outer?.full || !outer.span.attributes?.[EVENT_ID]) continue;
    const same = calls.filter(({ span }) => agree(span, outer.span, [EVENT_ID])), [call] = same.length ? same : calls;
    const certain = same.length ? same.length === 1 && agree(call.span, outer.span, [OUTPUT_TOKENS], true)
      : calls.length === 1 && agree(call.span, outer.span, [INVOCATION_ID, INPUT_TOKENS, OUTPUT_TOKENS, FINISH_REASONS]);
    if (certain && call.silent) found.add(call.span.id);
  }
  for (const { requests, records } of streams.values()) {
    if (!requests.length || requests.length > records.length) continue;
    const asked = Math.max(...requests.map(({ span }) => span.started ?? Infinity)), answered = Math.min(...records.map(({ span }) => span.started ?? -1));
    // The record of a Responses request goes on with the events of the request.
    const events = ({ span }: Reading) => String(span.attributes?.events ?? "");
    const opened = requests.map(request => events(request).replace(/\]$/, "")), longest = opened.reduce((one, other) => other.length > one.length ? other : one);
    if (asked <= answered && opened.every(text => longest.startsWith(text)) && records.every(record => events(record).startsWith(longest))) for (const { span } of requests) found.add(span.id);
  }
  return found;
}

/**
 * ADK writes `lookup_order_0` for the first call of a response if the model gave it no id, and the run gets an id of its
 * own. Such an id is a place in a list. It names the call only if a run repeats it.
 */
function withoutPlace(call: ToolRequest, ids: ReadonlySet<string | null>): ToolRequest {
  const { id, name } = call;
  return id !== null && name !== null && !ids.has(id) && id.startsWith(`${name}_`) && /^\d{1,3}$/.test(id.slice(name.length + 1)) ? { ...call, id: null } : call;
}

/** Tools through which a framework returns the final answer. Pydantic AI adds the name of the type if there are several. */
const OUTPUT_TOOL = /^final_(?:result|answer|output)(?:_|$)/;
/** Kept from the first reading of a span, because the end of the run is judged after its tool calls. */
const onlyForOutput = new WeakMap<ToolEvidenceSpan, boolean>();

function readModelSpans(spans: readonly ToolEvidenceSpan[], names: ToolNames) {
  return spans.filter(span => span.type !== "TOOL_CALL").map(span => {
    const roleless = (span.type === "INTERNAL" || span.type === null) && !ROLES.some(key => span.attributes?.[key] !== undefined);
    const role = roleless && span.attributes ? statedRole(span.attributes) : null;
    const root = rootAnswer(span);
    const generation = span.type === "LLM_GENERATION" || root === "recorded" || root === null && !!span.attributes && isModelOperation(span.attributes) || role === "model" || roleless && !!span.attributes && holdsResponse(span.attributes);
    const events = generation && span.responseWithheld && span.output !== HIDDEN && span.events ? { ...span.events, events: [...span.events.events, CUT_RESPONSE] } : span.events;
    const unclassified = roleless && !!span.events?.lostAttributes;
    const reading = span.attributes ? readToolRequests(span.attributes, events, generation, names, span.output, span.failed, roleless) : { response: [], turns: [], mentions: new Set<string>(), possible: new Set<string>(), repeated: new Set<string>(), called: new Set<string>(), unreadable: generation, silent: false, full: false, prepares: false };
    // `unmatched` later adds names from other spans to these requests, so this cannot be asked afterwards.
    onlyForOutput.set(span, reading.response.length > 0 && reading.response.every(({ name }) => name !== null && OUTPUT_TOOL.test(name)));
    const replies = !generation || !isReplyless(span.attributes, span.output);
    if (role === "tool") reading.called.add(span.label);
    // A step that names a tool, and is neither a model call nor a run of it, leaves open whether the tool ran.
    const named = generation || !span.attributes ? [] : namedTools(span.attributes).filter(call => call.name !== null);
    if (named.length) reading.turns.push(named);
    return { span, generation, silentRoot: root === "silent", replies, asked: generation && replies && !reading.prepares && !span.delegated, ...reading, unreadable: reading.unreadable || unclassified, silent: reading.silent && replies };
  });
}
/** Whether a model call wrote words, in whichever attribute or event its exporter keeps them. */
export const wroteWords = ({ attributes, events, output }: ToolEvidenceSpan): boolean => holdsWords(output ?? null)
  || [...Object.entries(attributes ?? {}), ...(events?.events ?? []).flatMap(event => /^gen_ai\.(?:user|system|assistant|tool)\.message$/.test(event.name) ? [] : Object.entries(event.attributes))].some(([key, value]) => isResponseKey(key) && holdsWords(value, isReplyText(key) ? 1 : 0));
/** Whether every tool that this model call asked for returns the final answer. */
export function asksOnlyForOutput(span: ToolEvidenceSpan): boolean {
  if (!onlyForOutput.has(span)) readModelSpans([span], new ToolNames());
  return onlyForOutput.get(span) ?? false;
}
/** The model calls of the agents in a run, with what each of them shows about its reply. Calls inside a tool or a subagent are left out. */
export function agentModelCalls(spans: readonly ToolEvidenceSpan[]): Array<{ id: string; /** It wrote something other than a request for a tool. */ answered: boolean }> {
  return readModelSpans(spans, new ToolNames()).flatMap(({ asked, span, silent, response, unreadable }) => asked ? [{ id: span.id, answered: !silent && !response.length && !unreadable && !span.failed || wroteWords(span) }] : []);
}

/** Kept from the search for missing tools, because reading every span twice takes too long. */
const modelCalls = new WeakMap<readonly ToolEvidenceSpan[], ModelCall[]>();
interface ModelCall { span: ToolEvidenceSpan; asked: readonly ToolRequest[]; silent: boolean; unreadable: boolean }
/** The model calls of the agents in a run, without those of a tool or a subagent and without a second record that lacks the response. */
export function modelCallsOf(spans: readonly ToolEvidenceSpan[]): readonly ModelCall[] {
  if (!modelCalls.has(spans)) toolCoverageGap(spans);
  return modelCalls.get(spans) ?? [];
}

/**
 * What the recorded runs may lack, or null when they cover everything the model asked for. The evidence rule in
 * `tool-evidence.ts` turns this into a state for each tool. Recorded runs stay certain either way.
 */
export function toolCoverageGap(spans: readonly ToolEvidenceSpan[]): ToolGap | null {
  const executed: ToolRequest[] = spans.filter(span => span.type === "TOOL_CALL")
    .map(span => ({ id: callId(...CALL_IDS.map(key => span.attributes?.[key])), name: span.toolName }));
  const names = new ToolNames();
  const readings = readModelSpans(spans, names);
  const twins = sameResponse(readings), pieces = fragments(readings), groups = [...twins, ...pieces], repeated = answeredElsewhere(readings, twins, pieces), asked = readings.some(reading => reading.asked),
    // A root that also states a model operation leaves the reply to the other model calls, if there are any.
    silent = readings.filter(reading => reading.silent && !repeated.has(reading.span.id) || reading.silentRoot && (!asked || wroteMore(reading.span, readings))).length;
  modelCalls.set(spans, readings.flatMap(({ asked: isAsked, span, response, silent: isSilent, unreadable }) => isAsked && !repeated.has(span.id) ? [{ span, asked: response, silent: isSilent, unreadable }] : []));
  // SDK wrappers repeat the response of the generation they enclose, so inner spans are counted first.
  const enclosed = new Map<string, ToolRequest[]>(), shared = new Map<string, ToolRequest[]>();
  for (const group of groups) { const calls: ToolRequest[] = []; for (const { span } of group) shared.set(span.id, calls); }
  const requests: ToolRequest[] = [];
  for (const { span, response } of [...readings].sort((a, b) => b.span.enclosing.length - a.span.enclosing.length)) {
    // With more calls than a snapshot can list, every tool is in doubt anyway.
    const group = shared.get(span.id), twin = group && group.length <= MAX_REQUESTS ? group : undefined, own = unmatched(response, [...new Set([...enclosed.get(span.id) ?? [], ...twin ?? []])], true);
    requests.push(...own); group?.push(...own);
    for (const id of own.length ? span.enclosing : []) append(enclosed, id, own);
  }
  const turns = readings.flatMap(reading => reading.turns).map(calls => calls.map(call => names.resolve(call)));
  // A result whose request was never captured is one more call, unless a request without an id could be the same one.
  const strays = new Map(turns.flat().flatMap(call => call.id !== null && call.name === null ? [[call.id, call] as const] : []));
  requests.push(...unmatched([...strays.values()], requests.filter(call => call.id === null || strays.has(call.id)), true));

  // The responses and every follow-up input each describe calls from this run. Each has to be covered on its own.
  const ids = new Set(executed.map(call => call.id));
  const otherAgent = onlyOtherAgentsAsked(spans, readings.filter(reading => reading.asked || reading.silentRoot).map(reading => reading.span));
  const noModel = otherAgent || !asked && !readings.some(reading => reading.silentRoot);
  const missing = [requests, ...turns].flatMap(calls => unmatched(calls.map(call => withoutPlace(call, ids)), executed));
  const unknown = readings.some(reading => reading.unreadable) ? "unreadable"
    : missing.some(call => call.name === null || call.joined) || readings.some(({ response }) => response.length >= MAX_REQUESTS) ? "unnamed" : noModel ? "noModel" : silent ? "silent" : null;
  const ran = new Set(executed.map(call => call.name));
  const mentions = [...new Set(readings.flatMap(reading => [...reading.mentions, ...[...reading.repeated].filter(name => !ran.has(name))]))];
  // The shape gives no id, so not even a recorded run with the same name shows that this was its request.
  const possible = new Set(readings.flatMap(reading => [...reading.possible])), byWord = new Map<string, string[]>();
  for (const name of ran) if (name) append(byWord, lastWord(name), [name]);
  // A snapshot keeps far fewer names. With more, or with too many to compare, every tool is in doubt.
  let comparisons = 50_000;
  const isKnown = (name: string) => !!byWord.get(lastWord(name))?.some(other => comparisons-- > 0 && couldMean(name, other));
  for (const name of new Set(readings.flatMap(reading => [...reading.called]))) if (possible.size <= MAX_REQUESTS && !isKnown(name)) possible.add(name);
  return missing.length || unknown || mentions.length || possible.size
    ? { names: [...new Set([...missing.flatMap(call => call.name ?? []), ...possible])], mentions, unknown, silent, noModel, ...(otherAgent ? { otherAgent: true as const } : {}) } : null;
}
