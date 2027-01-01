import { deriveCapturedAgentDefinitions } from "../agent-definitions";
import { AGENT_DEFINITION_LIMITS } from "../agent-definitions-protocol";
import { normalizeStoredSpan } from "../spans/normalize";
import { libraryConversation } from "../spans/adapters/library-messages";
import { genAiTextContent, lastGenAiReply, replyAfterTools } from "../spans/adapters/traceloop";
import type { NormalizedSpan } from "../spans/normalized";
import type { OtlpEvidence } from "../spans/otlp-evidence";
import { outputCompletionEvidence, type OutputCompletion } from "../spans/completion";
import { sanitizeWithReport } from "../verification/serialization";
import { agentModelCalls, asksOnlyForOutput, modelCallsOf, toolCoverageGap, wroteWords } from "./requested-tools";
import { isReplyless } from "./own-model-calls";
import { countedCalls } from "../stats/run-facts";
import { countedElsewhere, isPartOf, recordedBy, responseIdOf } from "../pricing/repeated-calls";
import { receiptOf, shortAttributes, wholeAttributes } from "./long-attributes";
import { EMPTY_REPLY_CONTRADICTED, EMPTY_REPLY_UNPROVEN, emptyReplyGap, isCutStructure, isEmptyReply, isEmptyWrapper, isHash, isStartOf, statesEmptyReply } from "./empty-reply";
import { saidBeforeEnd } from "./ending-words";
import { endingGap, runEnding, type EndingEvidence } from "./run-ending";
import { finishReasons } from "./run-review/conversation";
import { askedCalls, asksFor, framedInput, handoffTool, readGraphSteps } from "./framework-tools";
import { authorInGraph, authorOf, saidInGraph } from "./stated-reply";
import { noModelCall } from "./tool-evidence";
import { isResponseKey, modelEvents, type ModelEvents } from "./tool-requests";
import { isMasked, isWithheld } from "./tool-response";
import { EVALUATION_LIMITS as L, SNAPSHOT_VERSION, type Snapshot, type SnapshotRun, type SnapshotSpan, type ToolArgumentEvidence, type ToolResultEvidence } from "./protocol";
import { EvaluationError, isToolName, parseId } from "./validation";
import { hasDuplicateJsonKeys } from "../json-keys";
import { recordedEnd } from "../step-time";
import { LossyJsonNumberError, parseUniqueJsonEvidence } from "./json-evidence";
import { decimalSum } from "./decimal";
import { isCardRecord, keepForJudge } from "./card-records";
import { holdsNothingHidden } from "./hidden-values";
import { addLongResults, addSnapshotExtras, readCardsForJudge, withoutLongResults, type CapturedSpan } from "./snapshot-extras";
import { bytes, clipped, sanitizeJudgeText, sanitizeSnapshotText } from "./snapshot-text";
import { earlierText, type WordSpan } from "./agent-words";
import { addAgentContext, agentContext, CONTEXT_MARK_BYTES } from "./agent-context";
import { isPromptRun, markPromptRun } from "./prompt-run-evidence";

export { sanitizeInput, sanitizeSnapshotText } from "./snapshot-text";

const INPUT_ALIASES = ["gen_ai.usage.input_tokens", "ai.usage.inputTokens", "gen_ai.usage.prompt_tokens", "ai.usage.promptTokens", "ai.usage.prompt_tokens", "llm.token_count.prompt"];
const OUTPUT_ALIASES = ["gen_ai.usage.output_tokens", "ai.usage.outputTokens", "gen_ai.usage.completion_tokens", "ai.usage.completionTokens", "ai.usage.completion_tokens", "llm.token_count.completion"];
const TOTAL_ALIASES = ["gen_ai.usage.total_tokens", "ai.usage.totalTokens", "llm.token_count.total"];
const TOOL_NAME_ALIASES = ["ai.toolCall.name", "gen_ai.tool.name", "tool.name", "lk.function_tool.name"];
// These conventions label the span by operation and record the tool name in a separate attribute.
const NAMED_TOOL_CONVENTIONS = [["gen_ai.operation.name", "execute_tool"], ["ai.operationId", "ai.toolCall"], ["openinference.span.kind", "TOOL"]] as const;
function finite(value: unknown, integer = false): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && (!integer || Number.isSafeInteger(value)) ? value : null;
}
function sum(values: Array<number | null>): number | null {
  if (!values.length || values.some((value) => value === null)) return null;
  const total = decimalSum(values as number[]);
  return Number.isFinite(total) && total <= Number.MAX_SAFE_INTEGER ? total : null;
}
interface SpanView {
  row: SnapshotSpan; attrs: Record<string, unknown>; attrsAvailable: boolean; normalized: NormalizedSpan;
  /** Every attribute, also of a step that is too long for `attrs`, or null. */
  whole: Record<string, unknown> | null;
  /** The same, but where the whole is not there, long texts are cut. Null when nothing could be read. */
  facts: Record<string, unknown> | null;
  input: string | null; output: string | null; started: number | null; ended: number | null; complete: boolean;
  outputCompletion: OutputCompletion;
  inputSource: ToolArgumentEvidence["source"];
  outputSource: ToolResultEvidence["source"];
  error: boolean; statusKnown: boolean; provider: string; model: string;
  inputTokens: number | null; outputTokens: number | null; totalTokens: number | null;
}
function toolArguments(view: SpanView, identityAvailable: boolean, asked: () => ReturnType<typeof askedCalls>, forJudge = false): ToolArgumentEvidence {
  const unavailable = (status: ToolArgumentEvidence["status"]): ToolArgumentEvidence => ({ status, source: view.inputSource, value: null });
  if (!view.complete) return unavailable("incomplete");
  if (!identityAvailable || view.row.unavailable?.input) return unavailable("withheld");
  if (view.input === null) return unavailable(view.row.input_payload !== null ? "truncated" : "missing");
  if (typeof view.input !== "string") return unavailable("invalid");
  if (bytes(view.input) > L.MAX_TOOL_ARGUMENT_BYTES) return unavailable("truncated");
  const safe = forJudge ? sanitizeJudgeText(view.input) : sanitizeSnapshotText(view.input);
  if (safe.redacted) return unavailable("redacted");
  if (safe.truncated || safe.value === null) return unavailable("truncated");
  try {
    let parsed: { value: unknown } | null = null, fault: unknown;
    try { parsed = { value: parseUniqueJsonEvidence(safe.value) }; } catch (error) { fault = error; }
    const framed = framedInput(view.attrs, safe.value, parsed, asked);
    if (framed === "unreadable") return unavailable("invalid");
    if (!framed && !parsed) throw fault;
    const bounded = sanitizeWithReport((framed ?? parsed)!.value, forJudge ? { isHarmless: isCardRecord } : {});
    if (bounded.redacted) return unavailable("redacted");
    if (bounded.truncation) return unavailable("truncated");
    return { status: "available", source: view.inputSource, value: bounded.value };
  }
  catch (error) { return unavailable(error instanceof LossyJsonNumberError ? "truncated" : "invalid"); }
}
function first(attrs: Record<string, unknown>, keys: readonly string[], fallback?: unknown): unknown {
  for (const key of keys) if (Object.hasOwn(attrs, key)) return attrs[key];
  return fallback;
}
function textContentOnly(value: unknown, depth = 0): boolean {
  if (depth > 16) return false;
  if (typeof value === "string") return true;
  if (Array.isArray(value)) return value.every((part) => textContentOnly(part, depth + 1));
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  if (Object.hasOwn(obj, "role")) return textContentOnly(obj.parts ?? obj.content, depth + 1);
  if (obj.type === "text") return typeof obj.text === "string" || typeof obj.content === "string";
  return obj.type === undefined && Object.keys(obj).every((key) => key === "text" || key === "content")
    && (typeof obj.text === "string" || typeof obj.content === "string");
}
/** A field that is not known, or one that holds more than text, could hold an image or a file. */
function isPlainHumanMessage(kwargs: unknown): boolean {
  if (!kwargs || typeof kwargs !== "object") return false;
  const { content, additional_kwargs: more, response_metadata: metadata, type: _type, id: _id, name: _name, example: _example, ...unknown } = kwargs as Record<string, unknown>;
  return textContentOnly(content) && [more ?? {}, metadata ?? {}, unknown].every((value) => typeof value === "object" && value !== null && !Object.keys(value).length);
}
function hasNonTextPrompt(value: unknown): boolean {
  if (typeof value !== "string") return false;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return false; }
  const messages: unknown = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object"
    ? (parsed as Record<string, unknown>).messages ?? (parsed as Record<string, unknown>).items : undefined;
  if (!Array.isArray(messages)) return false;
  // LangChain sends prompts in batches. With one prompt in it, the batch is that prompt.
  return (messages.length === 1 && Array.isArray(messages[0]) ? messages[0] : messages).some((message) => {
    if (message?.type === "constructor" && Array.isArray(message.id)) {
      const kind = message.id.at(-1);
      return !["SystemMessage", "AIMessage", "ToolMessage", "FunctionMessage"].includes(kind) && (kind !== "HumanMessage" || !isPlainHumanMessage(message.kwargs));
    }
    if (!message || typeof message !== "object" || ["system", "developer", "assistant", "tool"].includes(message.role)
      || ["function_call", "function_call_output"].includes(message.type)) return false;
    return !textContentOnly(message.parts ?? message.content);
  });
}
function hasLossyUserInput(view: SpanView): boolean {
  if (hasNonTextPrompt(view.input)) return true;
  if (view.normalized.kind === "llm" && view.normalized.messages.some((message) => message.role === "user"
    && message.raw !== undefined && !textContentOnly(message.raw))) return true;
  for (const [key, value] of Object.entries(view.attrs)) {
    if (["ai.prompt.messages", "ai.prompt", "gen_ai.input.messages", "lk.chat_ctx", "traceloop.entity.input"].includes(key)
      && hasNonTextPrompt(value)) return true;
    if (/^gen_ai\.prompt\.\d+\.content$/.test(key)
      && !["system", "assistant", "tool"].includes(String(view.attrs[key.replace(/content$/, "role")]))) {
      let content = value;
      if (typeof content === "string") try { content = JSON.parse(content); } catch { /* ordinary text */ }
      if (!textContentOnly(content)) return true;
    }
  }
  return false;
}

/** What a step around an agent can state without holding any part of its work. A list of what is allowed, because the ways to record a reply cannot all be listed. */
const STRUCTURAL = new Set(["openinference.span.kind", "graph.node.id", "graph.node.name", "graph.node.parent_id", "agent.name", "session.id", "user.id", "gen_ai.operation.name", "gen_ai.agent.name", "gen_ai.agent.id",
  "gen_ai.conversation.id", "runphantom.event.id", "runphantom.event.name", "runphantom.user.id", "runphantom.conversation.id", "runphantom.replay.run_id"]);
const ADDED_AT_CAPTURE = ["otel.scope.name", "otel.scope.version", "otel.status.code"];
/** Whether the step says that it only groups others, was recorded in full, and states nothing but its place. */
function isStructural(receipt: string | null, stored: Record<string, unknown>): boolean {
  if (receipt === null || !["AGENT", "CHAIN"].includes(String(stored["openinference.span.kind"])) || !["undefined", "invoke_agent", "invoke_workflow"].includes(String(stored["gen_ai.operation.name"]))) return false;
  try {
    const { attributes, resource, scope, events, droppedAttributesCount, droppedEventsCount, capture } = JSON.parse(receipt) as OtlpEvidence;
    const around = new Set([...resource?.attributes ?? [], ...scope?.attributes ?? []].map(({ key }) => key));
    return attributes.every(({ key }) => STRUCTURAL.has(key)) && Object.keys(stored).every((key) => STRUCTURAL.has(key) || ADDED_AT_CAPTURE.includes(key) || around.has(key)) && !events.length && !droppedAttributesCount && !droppedEventsCount
      && capture.droppedAttributes === 0 && capture.droppedEvents === 0 && capture.truncatedValues === 0 && capture.invalidValues === 0 && capture.redactedValues === 0;
  } catch { return false; }
}

const OWN_TEXT = { input: ["runphantom.input", "traceloop.entity.input", "tool.input", "input.value"], output: ["runphantom.output", "traceloop.entity.output", "tool.output", "output.value"] };
const IN_EVENTS = { input: /"name":\s?"gen_ai\.(?:user\.message|content\.prompt|client\.inference\.operation\.details)"/, output: /"name":\s?"gen_ai\.(?:choice|content\.completion|client\.inference\.operation\.details)"/ };
/** Whether an agent step states its question or its reply only in messages, or as the result that every Pydantic AI agent states. Events that are too large to read can hold it as well. */
const onlyInMessages = ({ row, facts }: SpanView, side: "input" | "output"): boolean => !OWN_TEXT[side].some((key) => facts?.[key] !== undefined) && (facts?.[`gen_ai.${side}.messages`] !== undefined || side === "output" && facts?.final_result !== undefined || receiptOf(row) === null || IN_EVENTS[side].test(receiptOf(row)!));

/** A text this short can have the length of another one by chance, and nobody sets such a limit. */
const MIN_LIMIT = 100;

/** Whether a reply was read from span events of which some are missing. A response attribute can still hold all of it. */
function hasCutEvents({ row, whole, output }: SpanView, stored: ModelEvents | null): boolean {
  const attrs = whole ?? {};
  if (output === null || stored && !stored.replyLost) return false;
  const written = JSON.stringify(output).slice(1, -1);
  if (Object.entries(attrs).some(([key, value]) => (isResponseKey(key) || key === "final_result") && value === output)) return false;
  if (typeof attrs["gen_ai.output.messages"] === "string" && attrs["gen_ai.output.messages"].includes(`"${written}"`)) return false;
  try { return normalizeStoredSpan({ ...row, attributes: row.whole?.attributes ?? row.attributes, output_payload: null }).outputPayload !== output; } catch { return true; }
}

/** The output of the outermost step that holds a reply, such as a graph below a web request. Null when several say something at the same height, or when a model call was made outside of it. Then it may only have made a title, or put the question in other words. */
function replyAround(views: readonly SpanView[], ancestry: ReadonlyMap<string, readonly SpanView[]>): { value: string | null; holder: string | null } {
  const holding = new Set(views.flatMap((view) => view.row.span_type === "LLM_GENERATION" ? ancestry.get(view.row.id)!.map((ancestor) => ancestor.row.id) : []));
  const outputOf = (view: SpanView) => view.output ?? (typeof view.whole?.["output.value"] === "string" ? view.whole["output.value"] : null);
  const saying = views.filter((view) => holding.has(view.row.id) && view.row.span_type !== "LLM_GENERATION" && view.row.span_type !== "TOOL_CALL" && !!outputOf(view)?.trim() && !ancestry.get(view.row.id)!.some((ancestor) => ancestor.row.span_type === "TOOL_CALL"));
  const height = Math.min(...saying.map((view) => ancestry.get(view.row.id)!.length)), highest = saying.filter((view) => ancestry.get(view.row.id)!.length === height);
  const own = views.filter((view) => view.row.span_type === "LLM_GENERATION" && !ancestry.get(view.row.id)!.some((ancestor) => ancestor.row.span_type === "TOOL_CALL"));
  return highest.length === 1 && own.every((view) => ancestry.get(view.row.id)!.includes(highest[0])) ? { value: outputOf(highest[0]), holder: highest[0].row.id } : { value: null, holder: null };
}

/**
 * An agent that began after `first` had ended and was given the same question, while its own step holds no reply. It can have taken over, or have
 * named or judged the answer. Nothing recorded tells which, so neither reply is known to be the last word.
 */
function askedAgain(first: SpanView, agents: readonly SpanView[], calls: readonly SpanView[], ancestry: ReadonlyMap<string, readonly SpanView[]>): boolean {
  const questions = (agent: SpanView) => calls.filter((call) => ancestry.get(call.row.id)!.includes(agent) && !isReplyless(call.facts, call.output)).flatMap(({ normalized }) =>
    normalized.kind === "llm" ? normalized.messages.flatMap(({ role, content }) => role === "user" && typeof content === "string" && content.trim() ? [content.trim()] : []) : []);
  const own = new Set(questions(first));
  return own.size > 0 && agents.some((agent) => agent !== first && agent.started !== null && agent.started >= first.ended! && questions(agent).some((question) => own.has(question)));
}

/**
 * When the last exception was recorded on a step whose status nobody set. One that the step caught is no failure. The
 * SDK for Python says so of every exception that is recorded by hand, so on a model call the missing reply decides.
 */
function exceptionAt(receipt: string | null | undefined, onModelCall: boolean): number | null {
  if (!receipt?.includes('"exception"')) return null;
  let stored: Partial<OtlpEvidence>;
  try { stored = JSON.parse(receipt) as Partial<OtlpEvidence>; } catch { return null; }
  if (stored.status?.code) return null;
  const caught = ({ attributes }: OtlpEvidence["events"][number]) => attributes?.some(({ key, value }) => key === "exception.escaped" && ("boolValue" in value && !value.boolValue || "stringValue" in value && /^false$/i.test(value.stringValue)));
  const times = (stored.events ?? []).flatMap((event) => event.name === "exception" && event.timeUnixNano && (onModelCall || !caught(event)) ? [Number(event.timeUnixNano) / 1e6] : []);
  return times.length ? Math.max(...times) : null;
}

/** Build one immutable evaluation view from bounded SQL rows; never fetches data or contacts a provider. */
export function snapshotRun(run: SnapshotRun, captured: SnapshotSpan[], outputSpanId?: string): Snapshot {
  parseId(run.id);
  if (captured.length > L.MAX_SPANS) throw new EvaluationError("Trace contains too many spans for evaluation", 413);
  const { steps: spans, isGraph } = readGraphSteps(captured);
  if (outputSpanId !== undefined) parseId(outputSpanId);
  const parents = new Map<string, string | null>();
  for (const row of spans) {
    parseId(row.id); parseId(row.run_id);
    if (row.parent_span_id) parseId(row.parent_span_id);
    parents.set(row.id, row.parent_span_id || null);
  }
  // Bound every parent walk before retaining ancestry arrays or normalizing payloads.
  for (const row of spans) {
    const visited = new Set([row.id]);
    let parent = parents.get(row.id);
    while (parent && parents.has(parent) && !visited.has(parent)) {
      if (visited.size >= L.MAX_TRACE_DEPTH) throw new EvaluationError("Trace exceeds the evaluation ancestry depth limit", 413);
      visited.add(parent); parent = parents.get(parent);
    }
  }
  const warnings: string[] = [];
  const warn = (message: string) => { if (!warnings.includes(message) && warnings.length < 20) warnings.push(message.slice(0, 256)); };
  let redacted = false, truncated = false;
  const text = (value: unknown): string | null => {
    const safe = sanitizeSnapshotText(value);
    redacted ||= safe.redacted; truncated ||= safe.truncated;
    return safe.redacted || safe.truncated ? null : safe.value;
  };
  const views: SpanView[] = spans.map((row) => {
    parseId(row.id);
    if (row.run_id !== run.id) throw new EvaluationError("Span does not belong to the requested run");
    let attrs: Record<string, unknown> = {}, attrsAvailable = !row.unavailable?.attributes;
    if (row.attributes !== null) {
      if (bytes(row.attributes) > L.MAX_PAYLOAD_BYTES) attrsAvailable = false;
      else try {
        const raw: unknown = JSON.parse(row.attributes);
        if (!raw || typeof raw !== "object" || Array.isArray(raw) || hasDuplicateJsonKeys(row.attributes)) attrsAvailable = false;
        else attrs = raw as Record<string, unknown>;
      } catch { attrsAvailable = false; }
    }
    if (!attrsAvailable) attrs = {};
    const whole = attrsAvailable ? attrs : wholeAttributes(row), facts = whole ?? shortAttributes(row);
    const outputCompletion = attrsAvailable ? outputCompletionEvidence(row.attributes) : outputCompletionEvidence(whole, whole !== null);
    if (!facts) { truncated = true; warn("Some span attributes were withheld or malformed; dependent measurements are unavailable."); }
    const unavailableInput = row.unavailable?.input || row.input_payload !== null && bytes(row.input_payload) > L.MAX_PAYLOAD_BYTES;
    const unavailableOutput = row.unavailable?.output || row.output_payload !== null && bytes(row.output_payload) > L.MAX_PAYLOAD_BYTES;
    if (unavailableInput || unavailableOutput) {
      // A tool result keeps its own state on its call, and the prompt of a model call on the context for the judge, so a large one does not make the rest of the run unusable.
      truncated ||= row.span_type === "LLM_GENERATION" ? !!unavailableOutput : !!unavailableInput || row.span_type !== "TOOL_CALL";
      warn("Some payloads were withheld by the acquisition size limit.");
    }
    let normalized: NormalizedSpan = { kind: "other" };
    let adapterInput: string | undefined, adapterOutput: string | undefined;
    try {
      const match = normalizeStoredSpan({ ...row, attributes: attrsAvailable ? row.attributes : null,
        input_payload: unavailableInput ? null : row.input_payload, output_payload: unavailableOutput ? null : row.output_payload });
      normalized = match.normalized; adapterInput = match.inputPayload; adapterOutput = match.outputPayload;
    } catch { warn("A span's SDK payload could not be normalized."); }
    const input = unavailableInput ? null : row.input_payload ?? adapterInput ?? (typeof attrs["runphantom.input"] === "string" ? attrs["runphantom.input"] : null);
    const inputSource: ToolArgumentEvidence["source"] = row.input_payload !== null ? "inputPayload" : adapterInput !== undefined ? "adapterInput"
      : typeof attrs["runphantom.input"] === "string" ? "runphantomInput" : null;
    const output = unavailableOutput ? null : row.output_payload ?? adapterOutput ?? (typeof attrs["runphantom.output"] === "string" ? attrs["runphantom.output"] : null);
    const outputSource: ToolResultEvidence["source"] = row.output_payload !== null ? "outputPayload" : adapterOutput !== undefined ? "adapterOutput"
      : typeof attrs["runphantom.output"] === "string" ? "runphantomOutput" : null;
    const started = finite(row.start_time_ms), ended = finite(row.end_time_ms);
    const complete = started !== null && recordedEnd(row) !== null && ended !== null && ended >= started;
    const status = typeof row.status === "string" ? row.status.toUpperCase() : "";
    const error = status === "ERROR" || normalized.kind === "tool" && normalized.resultIsError;
    const usage = (aliases: readonly string[], fallback?: unknown) => facts ? finite(first(facts, aliases, fallback), true) : null;
    const inputTokens = usage(INPUT_ALIASES, row.input_tokens), outputTokens = usage(OUTPUT_ALIASES, row.output_tokens);
    const explicitTotal = first(facts ?? {}, TOTAL_ALIASES);
    let totalTokens = explicitTotal === undefined ? sum([inputTokens, outputTokens]) : finite(explicitTotal, true);
    if (totalTokens !== null && inputTokens !== null && outputTokens !== null && totalTokens !== inputTokens + outputTokens) {
      totalTokens = null; warn("A reported token total conflicts with its input/output counts.");
    }
    return { row, attrs, attrsAvailable, whole, facts, normalized, input, inputSource, output, outputSource, started, ended, complete, outputCompletion, error,
      statusKnown: facts !== null && ["OK", "UNSET", "ERROR"].includes(status),
      provider: text(first(attrs, ["gen_ai.provider.name", "llm.provider", "ai.model.provider", "gen_ai.system", "llm.system"], row.provider)) ?? "Unavailable",
      model: text(first(attrs, ["gen_ai.response.model", "ai.response.model", "llm.response.model_name", "gen_ai.request.model", "ai.model.id", "llm.model_name", "llm.request.model_name", "llm.request.model"], row.model)) ?? "Unavailable",
      inputTokens, outputTokens, totalTokens };
  });
  const byId = new Map<string, SpanView>();
  let structureComplete = true;
  for (const view of views) { if (byId.has(view.row.id)) structureComplete = false; byId.set(view.row.id, view); }
  const roots = views.filter((view) => !view.row.parent_span_id);
  if (!roots.length) structureComplete = false;
  function ancestors(view: SpanView): SpanView[] {
    const out: SpanView[] = [], visited = new Set([view.row.id]);
    let parent = view.row.parent_span_id;
    while (parent) {
      if (visited.has(parent)) { structureComplete = false; break; }
      visited.add(parent);
      const next = byId.get(parent);
      if (!next) { structureComplete = false; break; }
      out.push(next); parent = next.row.parent_span_id;
    }
    return out;
  }
  const ancestry = new Map(views.map((view) => [view.row.id, ancestors(view)]));
  if (!structureComplete) warn("A step above the recorded steps is missing, or steps point to each other in a way that cannot be right.");
  const complete = structureComplete && views.length > 0 && views.every((view) => view.complete);
  if (!complete) warn("A step is missing or never ended. Such a run can fail a check but never pass one.");
  const generations = views.filter((view) => view.row.span_type === "LLM_GENERATION");
  const agentRoots = views.filter((view) => view.row.span_type === "AGENT_ROOT"
    && !ancestry.get(view.row.id)?.some((ancestor) => ancestor.row.span_type === "AGENT_ROOT" || ancestor.row.span_type === "TOOL_CALL"));
  // A subagent captured as a run of its own is the agent of that run.
  const isSubagent = (view: SpanView) => !!view.row.parent_span_id && (view.row.name === "agent.subagent" || view.facts?.["runphantom.agent.role"] === "subagent" || !!view.facts?.["runphantom.agent.parent_id"]);
  const generationsOf = (agents: readonly SpanView[]) => generations.filter((view) => view.row.name !== "agent.subagent" && view.facts?.["runphantom.agent.role"] !== "subagent"
    && !view.facts?.["runphantom.agent.parent_id"] && !ancestry.get(view.row.id)?.some((ancestor) => ancestor.row.span_type === "TOOL_CALL"
      || ancestor.row.name === "agent.subagent" || ancestor.facts?.["runphantom.agent.role"] === "subagent"
      || ancestor.row.span_type === "AGENT_ROOT" && !agents.includes(ancestor)));
  let mainGenerations = generationsOf(agentRoots);
  // Some SDKs put a silent workflow agent around the agent that does the work. Its question and reply stand for the run only if nothing
  // outside of it could hold another: no text, no other agent, no model call and no tool.
  let innerAgent: SpanView | undefined;
  if (!mainGenerations.length && agentRoots.length === 1) {
    const [outer] = agentRoots, inner = views.filter((view) => view.row.span_type === "AGENT_ROOT" && ancestry.get(view.row.id)!.find((ancestor) => ancestor.row.span_type === "AGENT_ROOT") === outer);
    const silent = (view: SpanView) => view.attrsAvailable && view.input === null && view.output === null && !view.row.unavailable?.input && !view.row.unavailable?.output && view.row.name !== "agent.subagent"
      && !["AGENT_ROOT", "LLM_GENERATION", "TOOL_CALL"].includes(view === outer ? "" : view.row.span_type ?? "") && isStructural(receiptOf(view.row), view.attrs);
    if (inner.length === 1 && !isSubagent(inner[0]) && views.every((view) => view === inner[0] || ancestry.get(view.row.id)!.includes(inner[0]) || silent(view))) {
      innerAgent = inner[0]; mainGenerations = generationsOf([outer, innerAgent]);
    }
  }
  // With several agents, the model call that ended last shows which of them had the last word.
  const speaker = innerAgent ?? (agentRoots.length === 1 ? agentRoots[0] : undefined);
  if (speaker && (speaker.output === null || onlyInMessages(speaker, "output")) && !speaker.row.unavailable?.output) {
    speaker.output ??= lastGenAiReply(speaker.whole?.["gen_ai.output.messages"]) ?? null;
    // Only the model call that streamed the text knows whether it is whole.
    const written = speaker.output?.trim(), author = written && speaker.outputCompletion === "unconfirmed" ? mainGenerations.find((view) => view.output?.trim() === written) : undefined;
    if (author) speaker.outputCompletion = author.outputCompletion;
  }
  // An agent can state the words of all its model calls as one message. A provider that runs a tool itself puts the result into one reply, so
  // only a last model call that wrote exactly the words behind the last result shows that the words before it belong to earlier calls.
  let lastWords: SpanView | undefined;
  if (speaker?.output && speaker.whole && onlyInMessages(speaker, "output") && speaker.output === lastGenAiReply(speaker.whole["gen_ai.output.messages"])) {
    const words = replyAfterTools(speaker.whole["gen_ai.output.messages"])?.trim(), [last, before] = [...mainGenerations].sort((a, b) => (b.ended ?? Infinity) - (a.ended ?? Infinity));
    if (words && last?.complete && last.output?.trim() === words && (!before || before.ended !== null && before.ended <= last.started!)) {
      speaker.output = last.output; speaker.outputCompletion = last.outputCompletion; lastWords = speaker;
    }
  }
  const agentsWith = (text: "input" | "output") => {
    // With several agents, the first and the last model call show who was asked and who had the last word. One of them may have stopped before its reply.
    const own = agentRoots.filter((view) => view[text] !== null && (agentRoots.length === 1 || !onlyInMessages(view, text)));
    return own.length || !innerAgent || innerAgent[text] === null ? own : [innerAgent];
  };
  // A long step may state another reply than the model call below it, so nothing that it says about one may be missing.
  const isRead = (view: SpanView) => view.attrsAvailable || !!view.facts && !view.row.unavailable?.output && (!!view.whole || view.output !== null || view.facts["output.value"] === undefined);
  const generationProvenanceKnown = generations.every((view) => isRead(view)
    && ancestry.get(view.row.id)!.every(isRead));

  let selected: SpanView | undefined, isUnclear = false;
  let source: Snapshot["output"]["source"] = "unavailable", overtaken: SpanView | undefined;
  if (outputSpanId !== undefined) {
    selected = byId.get(parseId(outputSpanId));
    if (!selected) throw new EvaluationError("Selected response span does not belong to this run");
    if (selected.output === null) throw new EvaluationError("Selected response span has no readable output payload");
    source = "selected";
  } else {
    const rootOutputs = agentsWith("output").filter((view) => view.complete);
    if (rootOutputs.length === 1 && askedAgain(rootOutputs[0], agentRoots, mainGenerations, ancestry)) {
      overtaken = rootOutputs[0];
      warn("A second agent was asked the same question and its reply is not recorded. Choose the response step.");
    } else if (rootOutputs.length === 1) { selected = rootOutputs[0]; source = "agentRoot"; }
    else if (rootOutputs.length > 1) warn("Several agents in this run recorded a reply, so it is not clear which one counts. Choose the response step.");
    else if (generationProvenanceKnown) {
      const mainAncestors = new Set(mainGenerations.flatMap((view) => ancestry.get(view.row.id)!.map((ancestor) => ancestor.row.id)));
      // A label or a picture that comes last is not what the agent answered.
      const replying = mainGenerations.filter((view) => !isReplyless(view.facts, view.output));
      const leaves = (replying.length ? replying : mainGenerations).filter((view) => view.complete && !mainAncestors.has(view.row.id));
      const lastEnded = [...leaves].sort((a, b) => b.ended! - a.ended!).slice(0, 2);
      const terminal = leaves.filter((view) => {
        const latestOther = lastEnded[0] === view ? lastEnded[1] : lastEnded[0];
        return !latestOther || latestOther.ended! <= view.started!;
      });
      if (terminal.length === 1 && terminal[0].output !== null) {
        const author = (isGraph ? authorInGraph : authorOf)(replyAround(views, ancestry).value, terminal[0], leaves, (view) => view.output);
        if (author) { selected = author; source = "terminalGeneration"; }
        else { isUnclear = true; warn("The result of the run does not show which model call wrote the reply. Choose the response step."); }
      }
      else { isUnclear = leaves.filter((view) => view.output !== null).length > 1; warn("It is not clear which step holds the reply of the agent. Choose the response step."); }
    } else { isUnclear = true; warn("Details of some steps are missing, so it is not clear which model call belongs to the main agent. Choose the response step."); }
  }
  const safeOutput = sanitizeSnapshotText(selected?.output);
  redacted ||= safeOutput.redacted; truncated ||= safeOutput.truncated;
  const lastCall = mainGenerations.reduce<SpanView | undefined>((last, view) => !last || (view.ended ?? Infinity) >= (last.ended ?? Infinity) ? view : last, undefined);
  // Without a selected step, the one that would hold the reply tells whether it was too long to load. Beside a last call with a text, a long agent step can hold the whole conversation.
  const isLong = selected ? safeOutput.truncated && bytes(selected.output ?? "") > L.MAX_TEXT_BYTES
    : !lastCall?.output && (!!speaker?.row.unavailable?.output || !!lastCall?.row.unavailable?.output && !isReplyless(lastCall.facts) && !agentsWith("output").length);
  const isOuterLong = !selected && generations.some((view) => ancestry.get(view.row.id)!.some((ancestor) => ancestor.facts && !isRead(ancestor)));
  const unkept = safeOutput.redacted ? "redacted" as const : isLong ? "long" as const : isOuterLong ? "outer" as const : undefined;
  if (selected && !unkept && (safeOutput.truncated || safeOutput.value === null)) warn("The response was hidden, shortened or not recorded.");
  if (selected?.outputCompletion === "unconfirmed") warn("The selected response lacks trustworthy completion evidence; its captured output remains inspectable but completion is unknown.");
  let input: string | null = null;
  const rootInputs = agentsWith("input");
  if (rootInputs.length === 1) {
    if (hasNonTextPrompt(rootInputs[0].input)) warn("The input holds more than text, such as an image, so it cannot be compared with the input of a case.");
    else input = text(rootInputs[0].input);
  }
  else if (rootInputs.length > 1) warn("Several agents in this run recorded an input, so it is not clear which one was the question.");
  else if (generationProvenanceKnown) {
    const earliest = mainGenerations.every((view) => view.started !== null) ? Math.min(...mainGenerations.map((view) => view.started!)) : null;
    const firstGenerations = mainGenerations.filter((view) => earliest !== null && view.started === earliest);
    const firstGeneration = firstGenerations.length === 1 ? firstGenerations[0] : mainGenerations.length === 1 ? mainGenerations[0] : undefined;
    if (firstGeneration?.attrsAvailable && !firstGeneration.row.unavailable?.input) {
      const normalized = firstGeneration.normalized;
      const user = normalized.kind === "llm" ? normalized.messages.filter((message) => message.role === "user").at(-1) : undefined;
      if (hasLossyUserInput(firstGeneration)) {
        warn("The input holds more than text, such as an image, so it cannot be compared with the input of a case.");
      } else input = text(user ? user.content : firstGeneration.input);
    }
  }
  if (input === null) warn("It is not clear what this run was asked.");
  // LangChain states the response ID only deep inside the recorded output. A call right below it names the ID to look for.
  const answerOf = (view: SpanView): string | undefined => responseIdOf(view.facts) ?? generations.filter((other) => other.row.parent_span_id === view.row.id).flatMap((other) => responseIdOf(other.facts) ?? [])
    .find((id) => typeof view.whole?.["output.value"] === "string" && ['"id": ', '"id":'].some((key) => (view.whole!["output.value"] as string).includes(`${key}${JSON.stringify(id)}`)));
  const elsewhereCounted = countedElsewhere(generations.map((view) => ({ id: view.row.id, parent: view.row.parent_span_id ?? null, startedAt: view.started, endedAt: view.ended, inputTokens: view.inputTokens, outputTokens: view.outputTokens,
    ...recordedBy(view.facts ?? {}), responseId: answerOf(view) })), (id) => parents.get(id)), { skipped: copies, highest } = elsewhereCounted;
  const counted = new Set(generations.filter((view) => !copies.has(view.row.id)));
  const nested = new Set([...counted].filter((view) => isPartOf(ancestry.get(view.row.id)!.map(({ row }) => ({ id: row.id, kind: row.span_type })), elsewhereCounted)).flatMap((view) => [view, ...ancestry.get(view.row.id)!.filter((ancestor) => counted.has(ancestor))]));
  if (nested.size) warn("Nested generation usage may overlap; affected token totals are unavailable to avoid double-counting.");
  const usageOf = (view: SpanView, key: "inputTokens" | "outputTokens" | "totalTokens") => {
    const most = highest.get(view.row.id);
    return !most ? view[key] : key === "totalTokens" ? sum([most.inputTokens, most.outputTokens]) : most[key];
  };
  const metric = (rows: SpanView[], key: "inputTokens" | "outputTokens" | "totalTokens") => sum(rows.map((view) => nested.has(view) ? null : usageOf(view, key)));
  // The steps as they were stored, because the runs table counts those.
  const calls = countedCalls(captured.map((row) => ({ parent_span_id: null, start_time_ms: null, end_time_ms: null, duration_ms: null, model: null, provider: null, input_tokens: null, output_tokens: null, short_attributes: null, ...row,
    attributes_bytes: row.attributes === null ? row.unavailable?.attributes ? L.MAX_PAYLOAD_BYTES + 1 : null : bytes(row.attributes) })));
  const costs = new Map([...calls].map(([{ id }, { costUsd, costSource }]) => [id, costUsd !== null && costSource === "estimated" ? Number(costUsd.toFixed(12)) : costUsd]));
  const costUsd = sum([...costs.values()]), costEstimated = costUsd !== null && [...calls.values()].some(({ costSource }) => costSource === "estimated");
  const toolRows = views.filter((view) => view.row.span_type === "TOOL_CALL");
  let toolsComplete = complete;
  let argumentBytes = 0, judgeBytes = 0, askedBefore: ReturnType<typeof askedCalls> | undefined;
  const asked = () => askedBefore ??= generations.flatMap((view) => askedCalls(view.attrs));
  // The SDK allows another name for the tool than the one it derives, so only a request that the same agent made before proves it.
  const agentOf = (view: SpanView) => ancestry.get(view.row.id)!.find((ancestor) => ancestor.row.span_type === "AGENT_ROOT");
  const handoffs = new Map(toolRows.flatMap((view) => {
    const name = view.attrsAvailable ? handoffTool(view.attrs, view.row.name) : null;
    const isAsked = name !== null && generations.some((call) => call.ended !== null && view.started !== null && call.ended <= view.started && agentOf(call) === agentOf(view) && asksFor(call.attrs, name));
    return isAsked ? [[view.row.id, name] as const] : [];
  }));
  const tools = toolRows.slice(0, 200).map((view) => {
    const handoff = handoffs.get(view.row.id), rawName = handoff ?? (view.normalized.kind === "tool" ? view.normalized.name : view.row.name);
    let name = view.attrsAvailable ? text(rawName) : null;
    // Some adapters fall back to the span label when an explicit identity is empty or absent.
    const recorded = [...TOOL_NAME_ALIASES, ...(view.attrs["traceloop.span.kind"] === "tool" ? ["traceloop.entity.name"] : [])]
      .filter((key) => Object.hasOwn(view.attrs, key));
    const unnamed = !recorded.length && handoff === undefined && NAMED_TOOL_CONVENTIONS.some(([key, value]) => view.attrs[key] === value);
    if (!isToolName(name) || unnamed || recorded.some((key) => view.attrs[key] !== name)) {
      name = null; truncated = true;
      warn("A tool name is missing, invalid or ambiguous. Checks that depend on it may be inconclusive.");
    }
    if (name === null || !view.complete) toolsComplete = false;
    // The name still counts as written, but behind a mask it can be any tool.
    if (name !== null && isMasked(name)) { toolsComplete = false; warn("A tool name is masked, so it can stand for any tool. Checks that depend on an absent tool are inconclusive."); }
    const argumentsEvidence = toolArguments(view, name !== null, asked);
    if (argumentsEvidence.status === "available") {
      const size = bytes(JSON.stringify(argumentsEvidence.value));
      if (argumentBytes + size > L.MAX_TOOL_ARGUMENT_TOTAL_BYTES) {
        argumentsEvidence.status = "truncated"; argumentsEvidence.value = null;
      } else argumentBytes += size;
    }
    redacted ||= argumentsEvidence.status === "redacted";
    if (argumentsEvidence.status === "redacted") {
      const read = toolArguments(view, name !== null, asked, true), size = bytes(JSON.stringify(read.value));
      if (read.status === "available" && argumentBytes + judgeBytes + size <= L.MAX_TOOL_ARGUMENT_TOTAL_BYTES) { keepForJudge(argumentsEvidence, read); judgeBytes += size; }
    }
    truncated ||= argumentsEvidence.status === "truncated" || argumentsEvidence.status === "withheld";
    if (argumentsEvidence.status !== "available") warn("Some captured tool arguments are unavailable; argument checks may be inconclusive.");
    return { spanId: view.row.id, name: name ?? "Unavailable", startedAt: view.started, endedAt: view.ended, error: view.error, arguments: argumentsEvidence };
  }).sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity));
  if (tools.length !== toolRows.length) { toolsComplete = false; truncated = true; warn("Tool evidence list was bounded; name/order assertions are unavailable."); }
  const requests = views.map((view) => {
    const ancestors = ancestry.get(view.row.id)!, tool = ancestors.findIndex((ancestor) => ancestor.row.span_type === "TOOL_CALL");
    return { id: view.row.id, type: view.row.span_type, attributes: view.whole,
      output: view.row.output_payload, responseWithheld: isWithheld(view.row.output_payload), failed: view.error, label: view.row.name, parent: view.row.parent_span_id ?? null, started: view.started,
      events: receiptOf(view.row) === null || !view.row.whole && bytes(view.row.otlp_evidence ?? "") > L.MAX_PAYLOAD_BYTES ? null : modelEvents(receiptOf(view.row)),
      toolName: handoffs.get(view.row.id) ?? (view.normalized.kind === "tool" ? view.normalized.name : view.row.name),
      enclosing: (tool < 0 ? ancestors : ancestors.slice(0, tool)).map((ancestor) => ancestor.row.id), delegated: tool >= 0 || [view, ...ancestors].some(isSubagent) };
  });
  const gap = toolCoverageGap(requests);
  const outputCut = !!selected && hasCutEvents(selected, requests[views.indexOf(selected)].events);
  if (outputCut) warn("Part of the selected response may have been dropped by the exporter, so its text cannot be checked.");
  let unrecordedTools: string[] | undefined;
  const rootErrors = views.filter((view) => view.error && !view.row.parent_span_id && view.row.span_type === "AGENT_ROOT").length;
  const failedRoots = views.every((view) => view.statusKnown) && views.filter((view) => view.error).length > rootErrors ? rootErrors : 0;
  const modelCallMissing = toolsComplete && gap?.unknown === "noModel";
  const mentionedNames = gap?.mentions.filter((name) => isToolName(name) && sanitizeSnapshotText(name).value === name);
  const crowded = !!mentionedNames && bytes(JSON.stringify(mentionedNames)) > L.MAX_MENTIONED_BYTES;
  if (crowded) warn("The responses state too many names to keep, so any of them may be a tool request. Checks that depend on an absent tool are inconclusive.");
  const missing = !!gap && (gap.names.length > 0 || gap.unknown !== null);
  if (crowded) toolsComplete = false;
  if (missing) {
    const listed = gap.names.length <= L.MAX_UNRECORDED_TOOLS && gap.names.every((name) => isToolName(name) && sanitizeSnapshotText(name).value === name);
    if (toolsComplete && !crowded && !gap.unknown && listed) unrecordedTools = gap.names;
    toolsComplete = false;
    const absent = `The exporter recorded no response content for ${gap.silent} model call${gap.silent === 1 ? "" : "s"}, so checks that depend on an absent tool cannot be decided. Turn on content capture in the exporter to fix this.`;
    if (gap.silent) warn(absent);
    // An unfinished trace may still receive its model calls.
    if (complete && gap.noModel) warn(`${noModelCall(tools.length > 0, !!gap.otherAgent)}.`);
    if (gap.unknown === "unnamed" || gap.unknown === "unreadable" || gap.names.length > 0) warn(gap.unknown === "unreadable" ? "Part of a model response may be redacted, cut, malformed, dropped or withheld, so it may hide a tool request. Checks that depend on an absent tool are inconclusive."
      : `The model requested a tool that has no recorded execution${unrecordedTools ? ` (${clipped(unrecordedTools.join(", "), L.MAX_NAME)})` : ""}. Checks that depend on it may be inconclusive.`);
  }
  const emptyReply = isEmptyReply(safeOutput.value), modelCalls = emptyReply ? agentModelCalls(requests).flatMap(({ id, answered }) => { const view = byId.get(id); return view?.complete ? [{ view, answered }] : []; }) : [];
  const last = modelCalls.reduce<typeof modelCalls[number] | undefined>((latest, call) => !latest || call.view.ended! >= latest.view.ended! ? call : latest, undefined);
  // The last call recorded a whole empty response, or counts what it wrote. A count of 0 on both sides was not measured.
  const wroteNothing = !!last && !last.answered && !last.view.error && (selected === last.view || selected?.row.span_type === "AGENT_ROOT")
    && (statesEmptyReply(last.view.whole?.["output.value"]) || last.view.outputTokens === 0 && (last.view.inputTokens ?? 0) > 0);
  // A wrapper around a stream often records an empty reply, so an answer that a model call did write contradicts it.
  // After a handoff another agent gives the reply.
  const handedOver = emptyReply && generations.some((view) => view.complete && view.ended! > (last?.view.ended ?? 0) && !mainGenerations.includes(view) && requests.some((request) => request.id === view.row.id && wroteWords(request))
    && !ancestry.get(view.row.id)!.some((ancestor) => ancestor.row.span_type === "TOOL_CALL") && !modelCalls.some((call) => call.view === view) && !isReplyless(view.facts, view.output));
  const contradicted = handedOver || !!last?.answered || !wroteNothing && !gap?.silent && modelCalls.some(({ answered }) => answered);
  // Without such a statement, every call has to be known to have asked only for tools. Run Phantom writes the answer of its own prompt runs, so an empty one is what the model sent.
  const provenEmpty = emptyReply && (!!run.prompt_only || isPromptRun(views.map((view) => view.attrs)) || !contradicted
    && (wroteNothing || (gap?.unknown ?? null) === null && !gap?.silent && !gap?.noModel && modelCalls.some(({ view }) => !view.error)));
  if (emptyReply && !provenEmpty) warn(contradicted ? EMPTY_REPLY_CONTRADICTED : EMPTY_REPLY_UNPROVEN);
  const isCut = (view: SpanView) => isCutStructure(view.output) || Object.entries(view.whole ?? {}).some(([key, value]) => isResponseKey(key) && isCutStructure(value, key));
  const writing = mainGenerations.filter((view) => view.complete && view.output !== null).sort((a, b) => b.ended! - a.ended!)[0] as SpanView | undefined;
  // One limit cuts every attribute to the same length. A reply is then plain text that shows no sign of it, but a message beside it stops inside its JSON.
  const characters = selected?.output ? [...selected.output].length : 0;
  const isAtLimit = characters >= MIN_LIMIT && views.some((view) => Object.entries(view.whole ?? {}).some(([key, value]) => typeof value === "string" && value !== selected!.output && value.length >= characters && value.length <= characters * 2 && [...value].length === characters && isCutStructure(value, key)));
  // A tool can return a hash, and then the agent may answer with it.
  const doubt = !selected || safeOutput.value === null || emptyReply ? unkept
    : isAtLimit || isCut(selected) || writing && writing !== selected && (isCut(writing) && writing.output === selected.output || typeof writing.output === "string" && typeof selected.output === "string" && isStartOf(selected.output, writing.output)) ? "cut" as const
    : source === "agentRoot" && isEmptyWrapper(safeOutput.value) && !generations.some((view) => typeof view.output === "string" && view.output.trim() === safeOutput.value!.trim()) ? "empty" as const
    : isHash(safeOutput.value) && !input?.includes(safeOutput.value.trim()) && !views.some((view) => view.row.span_type === "TOOL_CALL" && typeof view.output === "string" && view.output.includes(safeOutput.value!.trim())) ? "hashed" as const : unkept;
  if (doubt) warn(emptyReplyGap({ value: safeOutput.value, spanId: null, source, complete: false, doubt })!);
  const groups = new Map<string, SpanView[]>();
  const modelOf = (view: SpanView) => JSON.stringify([view.provider, view.model]);
  for (const view of counted) {
    const key = modelOf(view);
    const group = groups.get(key) ?? []; group.push(view); groups.set(key, group);
  }
  const modelCosts = new Map<string, Array<number | null>>();
  for (const view of generations) {
    const cost = costs.get(view.row.id);
    if (cost === undefined) continue;
    const key = modelOf(view), known = modelCosts.get(key);
    if (known) known.push(cost); else modelCosts.set(key, [cost]);
  }
  const models = [...groups].slice(0, 100).map(([key, group]) => ({ provider: clipped(group[0].provider, L.MAX_NAME), model: clipped(group[0].model, L.MAX_NAME),
    requests: group.length, errorSpans: group.every((view) => view.statusKnown) ? group.filter((view) => view.error).length : null,
    inputTokens: metric(group, "inputTokens"), outputTokens: metric(group, "outputTokens"), costUsd: sum(modelCosts.get(key) ?? []) }));
  if (groups.size > models.length) { truncated = true; warn("Provider/model evidence list was bounded."); }
  const requested = new Map(requests.map((request) => [request.id, request]));
  // An agent step can state the words that the model said before a tool as if they were its reply. An event, a tool as the reason for
  // the end, or a repeated text does not show that anything came after the tool, so the last model call decides.
  // A step does not show where its reply came from when its attributes could not be read, or events of it were left out.
  const unknownOrigin = (view: SpanView) => !view.facts || /"droppedEvents(?:Count)?":\s?[1-9]/.test(receiptOf(view.row) ?? "") && !OWN_TEXT.output.some((key) => view.facts![key] !== undefined);
  const stated = source === "agentRoot" && selected && (onlyInMessages(selected, "output") || unknownOrigin(selected)) && selected.facts?.final_result === undefined ? selected : undefined;
  const onlyInEvent = !!stated && stated !== lastWords && stated.output !== lastGenAiReply(stated.whole?.["gen_ai.output.messages"]);
  const beforeTool = !!stated && (onlyInEvent || /^(?:tool|function)/i.test(finishReasons(stated.facts ?? {}).at(-1) ?? "")
    || generations.some((view) => [view.output, ...libraryConversation(view.whole ?? {}, requested.get(view.row.id)?.events?.events ?? []).output.map(genAiTextContent)].some((text) => text?.trim() === stated.output?.trim())));
  // The stored copy of a long event is short, and a request for a tool may have stood in the rest. A reason for the end of the call tells.
  const requestUnclear = onlyInEvent && onlyInMessages(stated!, "output") && gap?.unknown === "unreadable" && !!lastCall && !finishReasons(lastCall.facts ?? {}).length;
  const evidence: EndingEvidence = { agents: new Set((innerAgent ? [innerAgent] : agentRoots).map((view) => view.row.id)), // The last own model call only stands in for a reply that nobody recorded.
    reply: source === "agentRoot" || source === "selected" ? { value: selected!.output, spanId: selected!.row.id, holder: selected!.row.id, unrecorded: emptyReply && !provenEmpty || doubt === "empty" || beforeTool } : { ...replyAround(views, ancestry), spanId: null, unrecorded: true },
    answersWithTool: (id) => { const request = requested.get(id); return !!request && asksOnlyForOutput(request); },
    steps: views.map((view) => ({ id: view.row.id, type: view.row.span_type, failed: view.error, started: view.started, ended: view.ended, above: ancestry.get(view.row.id)!.map((ancestor) => ancestor.row.id),
      attributes: view.whole, input: view.input, output: view.output,
      events: requested.get(view.row.id)?.events?.events ?? [], lossy: requested.get(view.row.id)?.events?.lostAttributes ?? false, raised: view.error ? null : exceptionAt(receiptOf(view.row), view.row.span_type === "LLM_GENERATION") })) };
  // Either agent can have had the last word, so both have to have finished.
  const firstEnding = overtaken ? runEnding({ ...evidence, reply: { value: overtaken.output, spanId: overtaken.row.id, holder: overtaken.row.id } }) : "finished", ending = firstEnding === "finished" ? runEnding(evidence) : firstEnding;
  if (complete && ending !== "finished") warn(endingGap({ ending })!);
  // Only a run with a gap keeps these two, so a complete one is saved as before.
  const otherReplies = source === "terminalGeneration" || !selected ? (innerAgent ? [innerAgent] : agentRoots).filter((view) => view.row.unavailable?.output || !!view.output?.trim() && view.output.trim() !== selected?.output?.trim()) : [];
  const elsewhere = complete && ending === "finished" && selected ? undefined : otherReplies.some((view) => !view.complete) ? "unended" as const : otherReplies.length || !selected && (isUnclear || isGraph && replyAround(views, ancestry).value !== null) ? "unclear" as const : undefined;
  const isBeforeEnd = source === "terminalGeneration" && (!!elsewhere || saidBeforeEnd(ending));
  // Words after the last tool are what the agent answered, even if the run then broke.
  const isLast = isBeforeEnd && !!safeOutput.value?.trim() && !elsewhere && ending !== "unanswered" && !modelCallsOf(requests).find(({ span }) => span.id === selected!.row.id)?.asked.length && !/^(?:tool|function)/i.test(finishReasons(selected!.facts ?? {}).at(-1) ?? "")
    && toolRows.every((view) => view.started !== null && view.started < selected!.started!);
  const snapshot: Snapshot = {
    version: SNAPSHOT_VERSION, runId: run.id, runName: clipped(text(run.display_name ?? run.event_name ?? run.name ?? run.id) ?? "Unavailable", L.MAX_NAME), capturedAt: Date.now(),
    complete, spanCount: spans.length, warnings, input, output: { value: safeOutput.value, spanId: selected?.row.id ?? null, source,
      complete: complete && !!selected?.complete && selected.outputCompletion !== "unconfirmed" && !outputCut && !requestUnclear && safeOutput.value !== null && !safeOutput.redacted && !safeOutput.truncated && !doubt && (!emptyReply || provenEmpty), ...(doubt ? { doubt } : {}), ...(provenEmpty ? { empty: true } : emptyReply && contradicted ? { empty: false } : {}), ...(isLast ? { lastWords: true as const } : isBeforeEnd ? { at: selected!.started! } : {}), ...(elsewhere ? { elsewhere } : {}) },
    tools, toolsComplete, ...(tools.length < toolRows.length && (missing || crowded) ? { toolsCut: true as const } : {}), ...(unrecordedTools ? { unrecordedTools } : {}), ...(gap?.unknown === "silent" ? { responseContentMissing: true as const } : {}), ...(modelCallMissing ? { modelCallMissing: true as const, ...(gap?.otherAgent ? { otherAgentAsked: true as const } : {}) } : {}), ...(failedRoots ? { failedRoots } : {}), ending, agentCalls: gap?.noModel ? "missing" : "recorded", ...(mentionedNames?.length && !crowded ? { mentionedNames } : {}), metrics: { inputTokens: metric([...counted], "inputTokens"), outputTokens: metric([...counted], "outputTokens"), totalTokens: metric([...counted], "totalTokens"),
      durationMs: complete ? Math.max(...views.map((view) => view.ended!)) - Math.min(...views.map((view) => view.started!)) : null,
      costUsd, ...(costEstimated ? { costEstimated: true as const } : {}), toolCalls: missing || crowded ? null : toolRows.length,
      errorSpans: views.every((view) => view.statusKnown) ? views.filter((view) => view.error).length : null },
    models, redacted, truncated,
  };
  markPromptRun(snapshot, views.map(view => view.attrs), !!run.prompt_only);
  const toolStarts = toolRows.flatMap((view) => view.started ?? []);
  const context = agentContext(mainGenerations.map((view) => ({ normalized: view.normalized, input: view.input, attributes: view.attrs, startedAt: view.started,
    readable: view.attrsAvailable && !view.row.unavailable?.input })), input, toolStarts.length ? Math.min(...toolStarts) : null, sanitizeSnapshotText);
  const evidenceLimit = L.MAX_SNAPSHOT - (context ? CONTEXT_MARK_BYTES : 0);
  // Absent argument evidence stays unavailable; preserve established identity/timing evidence first.
  let size = bytes(JSON.stringify(snapshot));
  for (let i = snapshot.tools.length - 1; i >= 0 && size > evidenceLimit; i--) {
    delete snapshot.tools[i].arguments;
    snapshot.truncated = true;
    warn("Tool argument evidence was shortened to the snapshot storage limit.");
    size = bytes(JSON.stringify(snapshot));
  }
  if (snapshot.mentionedNames && size > evidenceLimit) {
    delete snapshot.mentionedNames; delete snapshot.unrecordedTools;
    snapshot.toolsComplete = false; snapshot.metrics.toolCalls = null; snapshot.truncated = true;
    warn("Names in the responses were left out at the snapshot storage limit. Checks that depend on an absent tool are inconclusive.");
    size = bytes(JSON.stringify(snapshot));
  }
  while (size > evidenceLimit && (snapshot.tools.length || snapshot.models.length)) {
    snapshot.truncated = true;
    if (snapshot.tools.length) { snapshot.tools.pop(); snapshot.toolsComplete = false; delete snapshot.unrecordedTools; if (snapshot.metrics.toolCalls === null) snapshot.toolsCut = true; }
    else snapshot.models.pop();
    warn("Snapshot evidence was shortened to its storage limit; independent numeric measurements remain intact.");
    size = bytes(JSON.stringify(snapshot));
  }
  if (size > L.MAX_SNAPSHOT) throw new EvaluationError("Snapshot exceeds its storage limit", 413);
  const nearestAgent = (view: SpanView) => (view.row.span_type === "AGENT_ROOT" ? view : agentOf(view))?.row.id ?? null;
  const spoken = new Map(views.map((view, index): [string, WordSpan] => [view.row.id, { id: view.row.id, started: view.started, ended: view.ended, agent: nearestAgent(view), cut: () => hasCutEvents(view, requests[index].events),
    told: () => view.normalized.kind === "llm" && view.normalized.messages.length ? view.normalized.messages.flatMap(({ role, content }) => role === "assistant" && typeof content === "string" ? [content] : []) : null }]));
  const repliers = [...new Set([selected && nearestAgent(selected), innerAgent?.row.id, ...(agentRoots.length === 1 ? [agentRoots[0].row.id] : [])])].filter((id): id is string => !!id);
  const earlier = isPromptRun(views.map((view) => view.attrs)) || run.prompt_only ? { complete: true, items: [] }
    : earlierText(requests, spoken, { value: selected?.output ?? null, spanId: selected?.row.id ?? null, agents: repliers, ...(isGraph ? { said: saidInGraph(replyAround(views, ancestry).value) } : {}) }, toolRows.map((view) => ({ name: handoffs.get(view.row.id) ?? (view.normalized.kind === "tool" ? view.normalized.name : view.row.name), startedAt: view.started })), (value) => { const safe = sanitizeSnapshotText(value); return safe.redacted || safe.truncated ? null : safe.value; }, !!gap?.noModel);
  const steps = views.map(({ row, complete, output, outputSource }, index): CapturedSpan =>
    ({ row, complete, output, outputSource, attributes: requests[index].attributes, ancestors: ancestry.get(row.id)!.map((ancestor) => ancestor.row.id), ...(copies.has(row.id) ? { copy: true as const } : {}) }));
  addSnapshotExtras(snapshot, earlier, steps, sanitizeSnapshotText, evidenceLimit);
  // Existing output/tools/metrics and verdict semantics take priority over optional provenance storage.
  const remaining = evidenceLimit - bytes(JSON.stringify(snapshot)) - 32;
  if (remaining > 0) {
    const definitions = deriveCapturedAgentDefinitions(captured, Math.min(remaining, AGENT_DEFINITION_LIMITS.metadataBytes));
    if (definitions) snapshot.agentDefinitions = definitions;
  }
  addAgentContext(snapshot, context, L.MAX_SNAPSHOT);
  addLongResults(snapshot, steps, sanitizeSnapshotText);
  readCardsForJudge(snapshot, steps, sanitizeJudgeText);
  const isWhole = snapshot.complete && snapshot.toolsComplete && snapshot.output.complete && snapshot.output.at === undefined && snapshot.tools.every((tool) => tool.arguments?.status === "available" && tool.result?.status === "available");
  if (!isWhole && holdsNothingHidden(captured, selected?.row.id ?? null)) {
    snapshot.nothingHidden = true;
    // The exporter can keep the text of a model without its request for a tool, so a tool that began later tells as well. One inside the call can have run before the text.
    if (source === "terminalGeneration" && !snapshot.output.lastWords && toolRows.some((view) => !(view.started! < selected!.started!) && !ancestry.get(view.row.id)!.includes(selected!))) snapshot.output.at = selected!.started!;
    if (bytes(JSON.stringify(withoutLongResults(snapshot))) > L.MAX_SNAPSHOT || bytes(JSON.stringify(snapshot)) > L.MAX_SNAPSHOT_WITH_RESULTS) {
      delete snapshot.nothingHidden;
      if (!isBeforeEnd) delete snapshot.output.at;
    }
  }
  return snapshot;
}
