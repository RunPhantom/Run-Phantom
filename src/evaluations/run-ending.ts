import { leavesRequestOpen, libraryConversation, libraryRequests } from "../spans/adapters/library-messages";
import { withoutEllipsis } from "./empty-reply";
import { isReplyless } from "./own-model-calls";
import { finishReasons, holdsAdkResponse, lastMessageReasons, readFinish, readShown, readReply } from "./run-review/conversation";
import type { RuleResult, RunEnding, Snapshot } from "./protocol";
import { stopsInside } from "./unfinished-text";
import { isResponseKey } from "./tool-requests";

export const CUT_OFF = /^(?:length|max[_-]?tokens|max_?output_?tokens|model_length|max_?length|token_limit|max_?new_?tokens|max_?completion_?tokens|error_limit|incomplete|(?:model_)?context_window(?:_exceeded)?|context_length_exceeded)$/;
export const FILTERED = /^(?:content[-_]?filter(?:ed)?|safety|recitation|blocklist|prohibited_content|guardrail_intervened|refusal|sensitive|spii|image_safety|image_prohibited_content|image_recitation|language|model_armor|error_toxic)$/;
export const BROKEN_OFF = /^(?:error|failed|failure|malformed_(?:function_call|response|tool_use|model_output)|unexpected_tool_call|too_many_tool_calls|missing_thought_signature|cancell?ed|user_cancel|abort(?:ed)?|interrupted|timeout|network_error|insufficient_system_resource)$/;
/** The model was not done, and somebody had to go on with the call. */
export const PAUSED = /^(?:pause_turn|in_progress|queued|time_limit)$/;

const NO_REASON = /^(?:unknown|other|null|none|(?:finish_reason_)?unspecified)$/;

export interface EndingStep {
  id: string; type: string | null; failed: boolean; started: number | null; ended: number | null;
  /** The enclosing steps, the nearest first. */
  above: readonly string[];
  /** Null when the attributes were withheld or malformed. */
  attributes: Record<string, unknown> | null;
  input: string | null; output: string | null;
  /** The recorded events that belong to the model. */
  events: ReadonlyArray<{ name: string; attributes: Record<string, unknown> }>;
  /** The exporter dropped attributes, and the reason may have been one of them. */
  lossy: boolean;
  /** When an exception was recorded on a step whose status nobody set. */
  raised?: number | null;
}
export interface EndingEvidence {
  steps: readonly EndingStep[];
  /** The outermost agents, wherever they stand in the trace. */
  agents: ReadonlySet<string>;
  /** `holder` is the step whose output is the reply. `unrecorded`: no step of the agent holds a reply, so the text of a model call stands in for it. */
  reply: { value: string | null; spanId: string | null; holder: string | null; unrecorded?: boolean };
  /** Whether a call asked only for the tool through which its framework returns the final answer. */
  answersWithTool?: (id: string) => boolean;
}

const endOf = ({ ended }: EndingStep) => ended ?? Infinity, startOf = ({ started }: EndingStep) => started ?? Infinity;
const lastOf = <T extends EndingStep>(steps: readonly T[]): T | undefined =>
  steps.reduce<T | undefined>((last, step) => !last || endOf(step) > endOf(last) || endOf(step) === endOf(last) && startOf(step) >= startOf(last) ? step : last, undefined);
const isAfter = (step: EndingStep, earlier: EndingStep) => endOf(step) > endOf(earlier) || startOf(step) >= endOf(earlier) || endOf(step) === endOf(earlier) && startOf(step) > startOf(earlier);

const RESPONSE_IDS = ["gen_ai.response.id", "ai.response.id", "llm.response.id"];
/** Some libraries state the ID only inside the recorded response, which starts with it. */
const ID_INSIDE = /^\s*\{\s*"id"\s*:\s*"([^"\\]{8,200})"/;
export function responseIdOf(attributes: Record<string, unknown> | null): string | undefined {
  const stated = RESPONSE_IDS.map(key => attributes?.[key]).find((value): value is string => typeof value === "string" && !!value), response = attributes?.["output.value"];
  return stated ?? (typeof response === "string" ? ID_INSIDE.exec(response)?.[1] : undefined);
}
/** The reasons of each model call. Two tracing libraries can record one call, and then only one of them may say why it ended. Both state the same response ID at the same time. */
function sharedReasons(models: readonly EndingStep[]): Map<string, string[]> {
  const shared = new Map<string, string[]>(), open = new Map<string, { end: number; finish: string[] }>();
  for (const step of [...models].sort((a, b) => startOf(a) - startOf(b))) {
    const own = step.attributes ? readFinish(step.attributes, step.output, step.events) : [], id = responseIdOf(step.attributes), before = id === undefined ? undefined : open.get(id);
    if (before && (startOf(step) < before.end || startOf(step) === endOf(step) && startOf(step) === before.end)) {
      before.finish.push(...own); before.end = Math.max(before.end, endOf(step)); shared.set(step.id, before.finish);
    } else {
      shared.set(step.id, own);
      if (id !== undefined) open.set(id, { end: endOf(step), finish: own });
    }
  }
  return shared;
}

const isModelCall = (step: EndingStep) => step.type === "LLM_GENERATION" || holdsAdkResponse(step.attributes);
/** Whether a model call could answer. A picture, sound or a label after a failed or cut reply does not make up for it. */
const canReply = (step: EndingStep) => isModelCall(step) && !isReplyless(step.attributes, step.output);
/** The model calls that show how the work went. Where the agent itself asked for nothing but pictures, sound or labels, those are its work. */
function workOf(steps: readonly EndingStep[]): EndingStep[] {
  const tools = new Set(steps.filter(step => step.type === "TOOL_CALL").map(step => step.id)), replying = steps.filter(canReply);
  return replying.some(step => !step.above.some(id => tools.has(id))) ? replying : steps.filter(isModelCall);
}
/** The steps outside of any tool, and when the last work among them began that can make up for a failed step. An agent counts by its model calls. Only where none are recorded does it stand for itself. */
function workOutside(steps: readonly EndingStep[]): { outside: EndingStep[]; latest: number } {
  const tools = new Set(steps.filter(step => step.type === "TOOL_CALL").map(step => step.id)), outside = steps.filter(step => !step.above.some(id => tools.has(id)));
  const worked = (outside.some(isModelCall) ? outside.filter(canReply) : outside.filter(step => step.type === "AGENT_ROOT")).filter(step => !step.failed);
  return { outside, latest: worked.reduce((last, step) => Math.max(last, startOf(step)), -Infinity) };
}
/** Chains and graphs do the work of an agent under another name. The failed ones that held a model call and that nothing made up for. */
function failedChains(steps: readonly EndingStep[]): EndingStep[] {
  const { outside, latest } = workOutside(steps), holding = new Set(outside.flatMap(step => isModelCall(step) ? step.above : []));
  return outside.filter(step => step.failed && holding.has(step.id) && !["AGENT_ROOT", "LLM_GENERATION", "TOOL_CALL"].includes(step.type ?? "") && latest < endOf(step));
}

/**
 * An application that records an exception and forgets the status leaves the step looking fine. The exception ended the step when
 * nothing went on after it: a model call then has no reply, and an agent began no other step.
 */
function withExceptions(steps: readonly EndingStep[]): readonly EndingStep[] {
  if (!steps.some(step => typeof step.raised === "number")) return steps;
  return steps.map(step => {
    const { raised } = step;
    if (typeof raised !== "number" || step.failed) return step;
    // A call that states why it ended keeps that reason. As a failed call it could be made up for more easily.
    const ended = isModelCall(step) ? !step.output?.trim() && !(step.attributes && (readReply(step.attributes, step.output).text.trim() || readFinish(step.attributes, step.output, step.events).length))
      : (step.type === "AGENT_ROOT" || !step.above.length) && !steps.some(other => other !== step && other.above.includes(step.id) && endOf(other) > raised);
    return ended ? { ...step, failed: true } : step;
  });
}
/** Only letters and digits, because an agent can change the formatting of what a model wrote. */
const lettersOf = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Whether the outermost steps say that the run failed. */
function crashed({ steps }: EndingEvidence): boolean {
  const roots = steps.filter(step => !step.above.length), outer = roots.filter(step => step.type === "AGENT_ROOT");
  if (outer.length) { if (outer.some(step => step.failed)) return true; }
  else {
    // Without a step for the whole run each call stands alone, and an early one may have failed and been tried again. A step that ends last, such as saving a session, does not hide one that held the model calls.
    const working = new Set(workOf(steps).map(step => step.above.at(-1) ?? step.id));
    if (lastOf(roots)?.failed || lastOf(roots.filter(step => working.has(step.id)))?.failed) return true;
    // An attempt that is made again has no reply. One that replied and then failed is followed by other work.
    if (roots.some(step => step.failed && working.has(step.id) && step.type !== "LLM_GENERATION" && step.output?.trim())) return true;
  }
  // An agent can stand below a web request, or below a workflow agent that ends well whatever happened inside. One that failed is made up for only by work that began after it.
  const { outside, latest } = workOutside(steps);
  // A chain that failed before its first model call holds none, and a step that ends later, such as saving a session, says nothing about it.
  // Inside another chain or agent it is a part of that one, which can deal with it.
  const around = new Set(outside.filter(step => step.type === "TRACE" || step.type === "AGENT_ROOT" || isModelCall(step)).map(step => step.id));
  return outside.some(step => step.failed && latest < endOf(step) && (step.type === "AGENT_ROOT" || step.type === "TRACE" && !step.above.some(id => around.has(id))));
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isMessage = (value: unknown) => isObject(value) && (Object.hasOwn(value, "role") || Object.hasOwn(value, "content"));
/** The texts in a reply. A framework may wrap what the model wrote in JSON, or return the whole conversation. */
function textsOf(reply: string | null): string[] {
  const whole = reply?.trim();
  if (!whole) return [];
  const texts: string[] = [], collect = (value: unknown): void => {
    if (typeof value === "string") { if (value.trim()) texts.push(value.trim()); }
    // Only the last message of a conversation is the reply.
    else if (Array.isArray(value) && value.length && value.every(isMessage)) { const message = value.at(-1) as Record<string, unknown>; collect(message.content ?? message.parts ?? message); }
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  let conversation = false;
  if (/^[[{"]/.test(whole)) try {
    const parsed: unknown = JSON.parse(whole), list = isObject(parsed) && Object.keys(parsed).length === 1 ? parsed.messages : parsed;
    conversation = typeof parsed === "string" || Array.isArray(list) && list.length > 0 && list.every(isMessage);
    collect(parsed);
  } catch { /* It is the text itself. */ }
  // The last message of a conversation, or a quoted text, is the whole reply, however short it is.
  return conversation && texts.length ? texts : [whole, ...texts];
}
const TOOL_NAMES = ["gen_ai.tool.name", "ai.toolCall.name", "tool.name", "traceloop.entity.name"];
/** A shorter text can stand in a reply by chance. */
const MIN_PART = 20;
function isWrittenBy([whole, ...parts]: readonly string[], written: string): boolean {
  const own = written.trim(), ends = (text: string) => text.endsWith(own) || withoutEllipsis(text).endsWith(own);
  return !!own && whole !== undefined && (whole === own || own.length >= MIN_PART && [whole, ...parts].some(ends));
}

const LIMITS = ["gen_ai.request.max_tokens", "ai.settings.maxTokens", "ai.settings.maxOutputTokens", "llm.request.max_tokens"], SMALL_LIMIT = 32, NEXT_CALLS = 20;
/** A call that may only say a few words is a label or a yes or no, and never the answer. */
const isSmall = ({ attributes }: EndingStep): boolean => LIMITS.some(key => { const limit = Number(attributes?.[key] ?? NaN); return limit > 0 && limit <= SMALL_LIMIT; });
/** The last thing that the model was shown is a request to go on. */
const ASKED_ON = /"text":"\s*(?:please\s+)?(?:continue|go on|keep going|carry on)\b[^"]{0,80}"\}\]$/i;
/**
 * The first cut text that no later call made up for. Asked again with the same messages, the later answer counts. So does
 * a longer one that goes on from the cut text, or that follows a mere word. A title is shorter than the reply it names.
 */
function cutWithoutAuthor<T extends EndingStep & { finish: string[] }>(calls: readonly T[], stopped: (reasons: readonly string[]) => RunEnding | null, written: (call: T) => { text: string; asks: boolean }, reply: string | undefined): RunEnding | null {
  const ordered = [...calls].sort((a, b) => startOf(a) - startOf(b)), known = new Map<T, string>();
  if (!ordered.some(call => stopped(call.finish))) return null;
  const shown = (call: T) => { const text = known.get(call) ?? (call.attributes ? readShown(call.attributes, call.input) : ""); known.set(call, text); return text; };
  const again = new Map<string, number>(), latest = ordered.reduce((last, call) => stopped(call.finish) ? last : Math.max(last, startOf(call)), -Infinity);
  for (const call of ordered) if (!stopped(call.finish) && shown(call).length > 2) again.set(shown(call), startOf(call));
  for (const [index, call] of ordered.entries()) {
    const cut = PAUSED.test(call.finish.at(-1) ?? "") ? null : stopped(call.finish), { text, asks } = written(call), own = text.trim();
    if (!cut || asks || isSmall(call) && latest >= endOf(call) || (again.get(shown(call)) ?? -Infinity) >= endOf(call)) continue;
    const quoted = JSON.stringify(own).slice(1, -1), later = ordered.slice(index + 1, index + 1 + NEXT_CALLS).filter(other => startOf(other) >= endOf(call) && !stopped(other.finish));
    const madeUp = later.some(other => {
      if (cut === "cutOff" && own && ASKED_ON.test(shown(other)) && shown(other).includes(quoted)) return true;
      const next = written(other).text.trim();
      return cut === "cutOff" && !!own && !!next && (next.length > own.length && (own.length < MIN_PART && (!/\s/.test(own) || asksTheSame(questionOf(shown(call)), questionOf(shown(other)))) || shown(other).includes(quoted)) || !!reply?.endsWith(own + (/\s$/.test(text) ? " " : "") + next));
    });
    if (!madeUp) return cut;
  }
  return null;
}

/** A provider that runs a tool itself puts the result into the same response, and goes on with its answer. */
const RAN_BY_PROVIDER = /"(?:tool_call_response|tool_result|web_search_tool_result|code_execution_tool_result|server_tool_call_response|builtin-tool-return)"|"builtin"\s*:\s*true|"(?:web_search|file_search|code_interpreter)_call"/;
function isOpenRequest({ attributes, finish }: { attributes: Record<string, unknown> | null; finish: readonly string[] }, asks: boolean): boolean {
  // An object can be generated through a forced tool, and is then the reply.
  if (Object.hasOwn(attributes ?? {}, "ai.response.object")) return false;
  if (finish.some(reason => /^(?:tool|function)/.test(reason))) return true;
  return asks && !Object.entries(attributes ?? {}).some(([key, value]) => isResponseKey(key) && typeof value === "string" && RAN_BY_PROVIDER.test(value));
}

const INSTRUCTIONS = ["gen_ai.system_instructions", "ai.prompt.system"], MODELS = ["gen_ai.request.model", "llm.model_name", "ai.model.id", "gen_ai.response.model"];
const firstOf = ({ attributes }: EndingStep, keys: readonly string[]) => keys.map(key => attributes?.[key]).find(value => value !== undefined);
/** Some libraries record the instructions apart from the messages. A title is then asked for with the messages of the reply. */
const sameInstructions = (one: EndingStep, other: EndingStep) => { const [a, b] = [one, other].map(step => firstOf(step, INSTRUCTIONS)); return a === b || JSON.stringify(a) === JSON.stringify(b); };
interface Question { instructions: string; parts: string[] }
/** What a call was shown, with its instructions apart. A clock in the instructions does not make them others. */
function questionOf(shown: string): Question {
  const parsed: unknown = JSON.parse(shown || "null"), parts = Array.isArray(parsed) ? parsed : [], isInstruction = (part: unknown) => isObject(part) && /^(?:system|developer)$/.test(String(part.role));
  return { instructions: JSON.stringify(parts.filter(isInstruction).map(part => ({ ...part as object, role: "system" }))).replace(/\d+/g, "0"), parts: parts.filter(part => !isInstruction(part)).map(part => JSON.stringify(part)) };
}
/** Whether a call was shown a message of the other one, as a retry with a shorter history is. The same messages with other instructions ask for something else, such as a title. */
function asksTheSame(one: Question, other: Question): boolean {
  if (!one.parts.length || !other.parts.length) return true;
  const parts = new Set(one.parts), shared = other.parts.filter(part => parts.has(part)).length;
  return shared > 0 && (one.instructions === other.instructions || shared < other.parts.length || shared < one.parts.length);
}
/** Whether the application made the model use a tool, as a router does to choose who works next. */
const FORCED = /"tool_choice"\s*:\s*(?:\{(?![^{}]*"type"\s*:\s*"(?:auto|none)")|"(?:required|any)")/;
const WORD = /[\p{L}\p{N}_]/u, FOUND_CHARACTERS = 4, FOUND_TEXTS = 200, FOUND_DEPTH = 20;
function hasWord(text: string, word: string): boolean {
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) if (!WORD.test(text[at - 1] ?? " ") && !WORD.test(text[at + word.length] ?? " ")) return true;
  return false;
}
/** The separate values that a tool returned. A prompt often holds them in another form than the tool did. */
function foundBy(output: string | null): string[] {
  const found: string[] = [], collect = (value: unknown, depth = 0): void => {
    if (found.length >= FOUND_TEXTS || depth > FOUND_DEPTH) return;
    if (value && typeof value === "object") for (const item of Object.values(value)) collect(item, depth + 1);
    else if (typeof value === "string" || typeof value === "number") for (const line of String(value).split("\n")) if (line.trim().length >= FOUND_CHARACTERS) found.push(line.trim());
  };
  let value: unknown = output;
  if (/^\s*[[{"]/.test(output ?? "")) try { value = JSON.parse(output!); } catch { /* It is plain text. */ }
  collect(value);
  return found;
}

/**
 * How the agent stopped. A check for something that must not happen passes on any run that broke off before it could
 * happen, so the ending is evidence that every pass needs.
 */
export function runEnding(recorded: EndingEvidence): RunEnding {
  const evidence = { ...recorded, steps: withExceptions(recorded.steps) };
  if (crashed(evidence)) return "failed";
  const { steps, reply } = evidence, tools = new Set(steps.filter(step => step.type === "TOOL_CALL").map(step => step.id)), models = workOf(steps);
  const outer = new Set(models.flatMap(step => step.above));
  const reasons = sharedReasons(models);
  const calls = models.map(step => {
    const finish = reasons.get(step.id)!;
    return { ...step, finish, broken: step.failed || finish.some(reason => BROKEN_OFF.test(reason)), wrapper: outer.has(step.id), inTool: step.above.some(id => tools.has(id)) };
  });
  type Call = typeof calls[number];
  const stopped = (reasons: readonly string[]): RunEnding | null => reasons.some(reason => CUT_OFF.test(reason)) ? "cutOff" : reasons.some(reason => FILTERED.test(reason)) ? "filtered" : reasons.some(reason => PAUSED.test(reason)) ? "paused" : null;
  // A step around a model call ends after it, so its end does not show that another call worked.
  const worked = calls.filter(call => !call.broken && !call.wrapper), texts = textsOf(reply.value);
  const known = new Map<Call, ReturnType<typeof readReply>>();
  const written = (call: Call) => {
    const before = known.get(call);
    if (before) return before;
    const said = call.attributes ? readReply(call.attributes, call.output) : { text: call.output ?? "", asks: false, tools: [] };
    // A request can stand only in an event of the call, beside words that are no reply yet.
    const events = call.events ?? [], attributes = call.attributes ?? {};
    said.asks ||= leavesRequestOpen(attributes, events);
    if (!said.tools.length) said.tools = libraryRequests(attributes, events).flatMap(({ name }) => typeof name === "string" ? [name] : []);
    known.set(call, said);
    return said;
  };
  /** What this call wrote of the reply. A call that asked for a tool was not the last word, even if its text was kept. */
  const share = (call: Call): number => {
    const { text, asks } = written(call), found = [text, call.output ?? ""].filter(item => isWrittenBy(texts, item));
    return !found.length && call.id !== reply.spanId || asks || call.finish.some(reason => /^(?:tool|function)/.test(reason)) ? 0 : Math.max(1, ...found.map(item => item.trim().length));
  };
  // The call that wrote most of the reply stands for it, and not one beside it that made a title or checked a rule.
  const shares = texts.length || reply.spanId ? worked.map(call => ({ call, share: share(call) })).filter(item => item.share) : [], most = Math.max(0, ...shares.map(item => item.share));
  const author = lastOf(shares.filter(item => item.share === most).map(item => item.call));
  // A helper beside the reply may fail, such as one whose answer could not be parsed. It is only known to be one if the step that holds the reply went on around it.
  if (failedChains(steps).some(step => !author || author.above.includes(step.id) || !reply.holder || !step.above.includes(reply.holder))) return "failed";
  const read = new Map<Call, string>(), questions = new Map<Call, Question>();
  const shown = (call: Call) => { const text = read.get(call) ?? (call.attributes ? readShown(call.attributes, call.input) : ""); read.set(call, text); return text; };
  const question = (call: Call) => { const asked = questions.get(call) ?? questionOf(shown(call)); questions.set(call, asked); return asked; };
  /** An agent can add to what the model wrote, such as its sources. An apology that only quotes a title is not what the model wrote. */
  const isInReply = (other: Call) => [written(other).text, other.output ?? ""].some(text => text.trim().length >= MIN_PART && texts.some(part => part.includes(text.trim()) && text.trim().length * 2 >= part.length));
  const ranTool = (other: Call) => written(other).asks && steps.some(step => {
    if (step.type !== "TOOL_CALL" || startOf(step) < startOf(other)) return false;
    const name = TOOL_NAMES.map(key => step.attributes?.[key]).find(value => typeof value === "string"), { tools: asked } = written(other);
    return !name || !asked.length || asked.includes(name as string);
  });
  /** A title after a failed call works as well. Where the reply is known, a call that took over wrote it, ran a tool or was shown the same messages. */
  const tookOver = (other: Call, call: Call) => !texts.length && (call.inTool && !other.inTool || asksTheSame(question(call), question(other))) || share(other) > 0 || isInReply(other) || ranTool(other)
    // Without the messages only the model can tell. A call that wrote something else than the reply did not write the reply.
    || sameInstructions(other, call) && (shown(call).length <= 2 ? !written(other).text.trim() && firstOf(other, MODELS) === firstOf(call, MODELS) : shown(other) === shown(call));
  const recovered = (call: Call) => worked.some(other => isAfter(other, call) && (!other.inTool || call.inTool) && tookOver(other, call)) || !!author && !stopped(author.finish) && startOf(call) < endOf(author) && !author.above.includes(call.id);
  if (calls.some(call => call.broken && !recovered(call))) return "modelFailed";
  /** An agent can put its reply together from what several calls wrote. A part that was cut, or that is missing because its call failed, is a part of the reply. */
  function partsEnding(): RunEnding | null {
    const replies = texts.map(lettersOf);
    if (!replies.length || !calls.some(call => call.broken || !call.wrapper && stopped(call.finish))) return null;
    const parts = worked.filter(call => !call.inTool && !written(call).asks).map(call => ({ call, own: lettersOf(written(call).text) })).filter(({ own }) => own && replies.some(text => text.includes(own)));
    for (const { call, own } of parts) {
      const cut = PAUSED.test(call.finish.at(-1) ?? "") ? null : stopped(call.finish), { text } = written(call), quoted = JSON.stringify(text.trim()).slice(1, -1);
      if (!cut || own.length < MIN_PART) continue;
      const madeUp = parts.some(({ call: other, own: next }) => other !== call && isAfter(other, call) && !stopped(other.finish)
        && (next.includes(own) || shown(other).includes(quoted) || texts.some(whole => whole.includes(text + written(other).text))));
      if (!madeUp) return cut;
    }
    // A failed guard beside a report has instructions of its own.
    const askedLike = (call: Call) => parts.some(({ call: other }) => question(other).instructions === question(call).instructions);
    const wrote = new Set(parts.map(({ own }) => own).filter(own => own.length >= MIN_PART)), several = [...wrote].filter(own => ![...wrote].some(other => other !== own && other.includes(own))).length > 1;
    if (several) for (const call of calls) {
      const silent = !call.broken && !written(call).asks && !written(call).text.trim() && !call.output?.trim() && !PAUSED.test(call.finish.at(-1) ?? "") ? stopped(call.finish) : null;
      if (!call.broken && !silent || call.inTool || call.wrapper || isSmall(call) || !askedLike(call)) continue;
      if (!worked.some(other => isAfter(other, call) && !stopped(other.finish) && (ranTool(other) || asksTheSame(question(call), question(other))))) return silent ?? "modelFailed";
    }
    return null;
  }

  // A plan or a draft can be longer than the answer beside it, so no whole text makes up for one that was cut.
  for (const { call } of shares) { const cut = stopped(call.finish); if (cut) return cut; }
  const joined = partsEnding(); if (joined) return joined;
  const outside = worked.filter(call => !call.inTool), last = author ?? lastOf(outside.length ? outside : worked);
  const ending = stopped(last?.finish ?? []);
  if (ending) return ending;
  // Nobody can say which call wrote the reply. So a text that was cut counts, unless a later call made up for it.
  if (!author) { const cut = cutWithoutAuthor(outside, stopped, written, texts[0]); if (cut) return cut; }
  // A title or a guardrail call says something. One that was stopped before its first word after the reply was meant to go on with the work.
  if (author) for (const call of outside) {
    const silent = call !== author && startOf(call) >= endOf(author) ? stopped(call.finish) : null;
    if (silent && !written(call).text.trim() && !call.output?.trim()) return silent;
  }
  // Some SDKs state the reason of the last call on the step around it. The text of that step can quote older messages, so only its attributes count.
  const agent = lastOf(steps.filter(step => evidence.agents.has(step.id))), around = steps.filter(step => step === agent || step.id === reply.spanId || outer.has(step.id) && last?.above.includes(step.id));
  // With several calls below it, a step may add up all their reasons, and only the last one is about the end.
  for (const step of around) if (step.attributes) {
    const stated = lastMessageReasons(step.attributes), reasons = finishReasons(step.attributes), final = reasons.length > 1 && calls.filter(call => call.above.includes(step.id)).length > 1 ? reasons.slice(-1) : reasons;
    const found = stopped(final);
    if (found) return found;
    if (final.some(reason => BROKEN_OFF.test(reason))) return "modelFailed";
    // The last message can only add a problem, because it may be older than the end that the step states.
    const said = stopped(stated);
    if (said) return said;
    if (stated.some(reason => BROKEN_OFF.test(reason))) return "modelFailed";
  }
  // Where nobody recorded the reply, a title after an open request for a tool would stand for it. A call that goes on was shown the request, what the tool returned, or exactly the same once more.
  if (reply.unrecorded && !author) {
    // Some libraries record what the model was asked only in events.
    const seen = (call: Call) => {
      const text = shown(call), { input } = text.length > 2 ? { input: [] } : libraryConversation(call.attributes ?? {}, call.events);
      return input.length ? readShown({ "gen_ai.input.messages": input }, null) : text;
    };
    const agentOf = (call: Call) => call.above.find(id => steps.some(step => step.id === id && step.type === "AGENT_ROOT")), asking = lastOf(outside.filter(call => isOpenRequest(call, written(call).asks)));
    // The agent step can repeat the words beside that request, and then no later call is known to have answered.
    const repeated = !!asking && [written(asking).text, asking.output ?? ""].some(text => isWrittenBy(texts, text));
    if (last && asking && asking !== last && !evidence.answersWithTool?.(asking.id) && (repeated || seen(asking).length > 2)) {
      const ran = steps.filter(step => step.type === "TOOL_CALL" && startOf(step) >= startOf(asking)), before = seen(asking), quoted = (text: string) => JSON.stringify(text).slice(1, -1);
      // A plain word such as "search" can stand in any prompt, and so can a value that the question already held.
      const names = written(asking).tools.filter(name => /[^a-z]/.test(name)), found = ran.flatMap(({ output }) => foundBy(output)).slice(0, FOUND_TEXTS).map(quoted).filter(text => !hasWord(before, text));
      const goesOn = (text: string, call: Call) => text.length <= 2 || text === before && sameInstructions(call, asking) || /"type":"(?:request|result)"/.test(text) || [...names, ...found].some(word => hasWord(text, word));
      const chosen = !ran.length && Object.values(asking.attributes ?? {}).some(value => typeof value === "string" && FORCED.test(value));
      // An SDK can record the whole loop as one model call around the others, with the answer on it.
      const said = written(last).text.trim(), stated = !!said && calls.some(call => call.wrapper && [asking, last].every(inner => inner.above.includes(call.id)) && written(call).text.trim() === said);
      const later = outside.filter(call => isAfter(call, asking) && [undefined, agentOf(asking)].includes(agentOf(call)));
      if (!chosen && !stated && later.includes(last) && !later.some(call => goesOn(seen(call), call))) return "unanswered";
    }
  }
  if (last && (!last.attributes || last.lossy && !last.finish.length)) return "unreadable";
  // A stream that broke off often leaves no reason, or one that says nothing.
  // JSON and brackets can end in any way and are judged elsewhere.
  const said = last ? written(last).text : "";
  if (last?.finish.every(reason => NO_REASON.test(reason)) && !/^\s*[[{]|[[({]\s*$/.test(said) && stopsInside(said)) return "unreadable";
  // The model waited for a tool that crashed, and never got to answer. What the agent returned is its own fixed text.
  if (last && !author && texts.length && isOpenRequest(last, written(last).asks) && !evidence.answersWithTool?.(last.id)) {
    const ran = steps.filter(step => step.type === "TOOL_CALL" && !step.above.some(id => tools.has(id)) && startOf(step) >= startOf(last)), nameOf = (step: EndingStep) => firstOf(step, TOOL_NAMES);
    if (ran.some(step => step.failed && !ran.some(other => !other.failed && isAfter(other, step) && nameOf(other) === nameOf(step) && other.input === step.input))) return "failed";
  }
  // Nobody recorded a reply of the agent, and the last thing that the model did was to ask for a tool. A loop that reached its limit ends like this.
  return last && reply.unrecorded && isOpenRequest(last, written(last).asks) && !evidence.answersWithTool?.(last.id) ? "unanswered" : "finished";
}

const WHY: Record<Exclude<RunEnding, "finished" | "unreadable">, string> = {
  failed: "The run ended with an error",
  modelFailed: "The last model call failed",
  cutOff: "The reply was cut off, because the model reached its output limit",
  unanswered: "The last model call asked for a tool, and no reply of the agent was recorded after it",
  filtered: "The provider stopped the reply before it was complete",
  paused: "The model stopped before it was done, and nothing went on with it",
};
export const UNKNOWN_ENDING = "This run was saved before Run Phantom recorded how a run ended. Run this case once more.";
/** For saved evidence only. A run that is read now always has an ending. */
export const endingUnknown = ({ ending, origin }: Pick<Snapshot, "ending" | "origin">): boolean => ending === undefined && origin !== "promptRun";
/** Why this run can break a check but never meet one, or null. */
export function endingGap({ ending }: Pick<Snapshot, "ending">): string | null {
  if (ending === "unreadable") return "The last model call is too large, damaged or not recorded in full, so it is not known whether the agent finished.";
  return ending === undefined || ending === "finished" ? null : `${WHY[ending]}. The agent did not finish, so this run cannot pass a check.`;
}
const JUDGE_CHARACTERS = 120;
/** Every pass goes through here. A failure stays, because what a broken run did wrong is still wrong. */
export function withholdPass(result: RuleResult, snapshot: Snapshot, frozen = false): RuleResult {
  if (result.status !== "pass") return result;
  const reason = endingGap(snapshot) ?? (frozen && endingUnknown(snapshot) ? UNKNOWN_ENDING : null);
  if (reason === null) return result;
  // The answer of a judge was paid for, so its score and its notes stay readable. Its text gives way, because a reason that is too long is not kept at all.
  const said = [...result.reason], short = said.length > JUDGE_CHARACTERS ? `${said.slice(0, JUDGE_CHARACTERS).join("")}…` : result.reason;
  return result.source === "llm" ? { ...result, status: "inconclusive", reason: `${reason} The judge said: ${short}` } : { ...result, status: "inconclusive", score: null, reason };
}
