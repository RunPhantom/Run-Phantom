import type { Snapshot } from "../protocol";
import { judgesOthers, partialFailure, reportedFailure } from "../run-review/outcome";
import { unwrapResult } from "../run-review/conversation";
import { pastForms, toolWords } from "../run-review/wording";
import { holdsMask } from "./masks";
import { evidenceLoss, type ToolCall } from "./tool-evidence";

/** `why` completes a sentence about the call. It never holds what the tool returned. */
export type CallOutcome = { state: "worked" } | { state: "failed"; why: "ended in an error" | "returned an error" } | { state: "unknown"; why: (call: string) => string };
type Reading = "clear" | "failed" | "unclear" | "hidden";
type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const STATE_KEY = /^(?:status|state|result|outcome|code)$/i, ERROR_KEY = /err(?:or)?s?(?![a-z])|exception|fail(?:ed|ure|ures)?(?![a-z])|fault/i;
const POSITIVE = /^(?:ok|okay|success|succeeded|successful|approved|complete|completed|done|accepted|paid|sent|created|processed|delivered|saved)$/i;
const SUCCESS_KEYS = new Set("success ok succeeded successful completed processed accepted approved applied delivered saved done sent executed".split(" "));
const NOTHING = /^(?:0+|none|null|nil|no|false|n\/?a|-)?$/i;
/** Where an SDK or a protocol keeps the answer of a tool. Other fields of a tool that only reads belong to what it read. */
const WRAPPERS = new Set("content output result data response body value kwargs lc_kwargs structuredContent messages text error errorText".split(" "));
/** Any sign of a refusal, in a short state or in a sentence. It never proves a failure, and it is enough not to claim a success. */
const NEGATIVE = /\b(?:fail\w*|err(?:or|ors|ored)?|exceptions?|declin\w*|reject\w*|denied|refused|refusal|unable|cannot|not|never|no such|\w+n't|time ?d? ?out|timeout|unavailable|invalid|cancel\w*|abort\w*|expired|unauthori[sz]ed|forbidden|sorry|bad (?:gateway|request)|insufficient|unsuccessful\w*|down|blocked|voided|impossible|problem|issue with)\b/i;
const NO_PROBLEM = /\b(?:no|0|zero|without(?: any)?|not any) (?:\w+ ){0,2}?(?:err(?:or|ors)|fail(?:ed|ure|ures)|problems?|exceptions?|issues?)\b/gi;
/** A Python or LangChain value that was printed instead of being sent as JSON. */
const PRINTED_FAILURE = /\bstatus\s*=\s*['"]error['"]|['"]?\b(?:success|ok|succeeded)\b['"]?\s*[:=]\s*false\b|['"]\w*(?:error|exception)\w*['"]\s*:\s*(?!\s|none\b|null\b|false\b|['"]{2}|0\b|\[\]|\{\})|\bis_?error['"]?\s*[:=]\s*true\b/i;
const MAX_NODES = 2_000, MAX_DEPTH = 10;

const plainWords = (text: string) => text.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replaceAll("’", "'");
const saysSuccess = (value: unknown): boolean => isObject(value) && Object.entries(value).some(([key, item]) => (key === "success" || key === "ok") && item === true || STATE_KEY.test(key) && typeof item === "string" && POSITIVE.test(item.trim()));
/** The frame around an answer says that the tool failed, whatever the answer reads like. */
const markedFailed = (value: Fields): boolean => value.isError === true || value.is_error === true || value.type === "error-text" || value.type === "error-json" || value.type === "tool-error" || value.state === "output-error"
  || value.status === "error" && (Object.hasOwn(value, "tool_call_id") || value.type === "tool" || value.type === "tool_result" || value.type === "function_call_output");
/** `"error_code": "00"` says that all went well. */
const withoutZeros = (value: unknown): unknown => isObject(value) ? Object.fromEntries(Object.entries(value).filter(([key, item]) => !(ERROR_KEY.test(key) && typeof item === "string" && NOTHING.test(item.trim())))) : value;

function textsOf(value: unknown, into = new Set<string>(), depth = 0): Set<string> {
  if (typeof value === "string") into.add(value);
  else if (value && typeof value === "object" && depth < MAX_DEPTH) for (const item of Object.values(value)) textsOf(item, into, depth + 1);
  return into;
}

function readAnswer(call: ToolCall): Reading {
  const tool = call.name, { effect, verb, objects } = toolWords(tool), judges = judgesOthers(tool), changes = effect !== "read" && !judges;
  const own = verb ? pastForms(verb) : [], done = new Set([...SUCCESS_KEYS, ...own, ...objects.flatMap(pastForms)]), ownWords = verb ? new RegExp(`\\b(?:${[verb, ...own].join("|")})\\b`, "gi") : null;
  // A tool often repeats what it was given, such as the reason "not as described". That says nothing about the outcome.
  const given = textsOf(evidenceLoss(call.arguments) === null ? call.arguments!.value : null);
  let nodes = 0, failed = false, unclear = false, hidden = false;
  const visit = (value: unknown, key: string, depth: number, positive: boolean): void => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) { unclear = true; return; }
    if (typeof value === "string") {
      if (holdsMask(value) && (!positive || key === "" || STATE_KEY.test(key) || ERROR_KEY.test(key))) hidden = true;
      if (key !== "" && given.has(value) && !STATE_KEY.test(key) && !ERROR_KEY.test(key)) return;
      if (/^\s*[[{"]/.test(value)) try { visit(JSON.parse(value), key, depth + 1, positive); return; } catch { /* Ordinary text. */ }
      if (PRINTED_FAILURE.test(value) || reportedFailure(tool, value)) unclear = true;
      else if (changes) {
        const said = plainWords(value).replace(NO_PROBLEM, " ");
        if (NEGATIVE.test(ownWords ? said.replace(ownWords, " ") : said)) unclear = true;
      }
    } else if (value === false) { if (changes && (key === "" || done.has(key))) unclear = true; }
    else if (Array.isArray(value)) for (const item of value) visit(item, key, depth + 1, positive);
    else if (isObject(value)) {
      if (markedFailed(value)) failed = true;
      if (reportedFailure(tool, withoutZeros(value))) unclear = true;
      const fine = positive || saysSuccess(value);
      for (const [name, item] of Object.entries(value)) {
        if (changes && ERROR_KEY.test(name) && item && !(typeof item === "string" && NOTHING.test(item.trim())) && !(typeof item === "object" && !Object.keys(item).length)) unclear = true;
        if (changes || WRAPPERS.has(name)) visit(item, name, depth + 1, fine);
        else if (holdsMask(item) && (!fine || STATE_KEY.test(name) || ERROR_KEY.test(name))) hidden = true;
      }
    }
  };
  const answer = call.result!.value, plain = withoutZeros(unwrapResult(answer));
  visit(answer, "", 0, false);
  if (failed) return "failed";
  const failure = reportedFailure(tool, withoutZeros(answer)) ?? reportedFailure(tool, plain);
  if (failure?.sure && changes && !saysSuccess(plain)) return "failed";
  return failure || unclear || partialFailure(tool, plain) ? "unclear" : hidden ? "hidden" : "clear";
}

const unknown = (why: (call: string) => string): CallOutcome => ({ state: "unknown", why });
const open = "so it is not known whether it worked";
const MAY_REPORT = unknown(name => `The result of ${name} may report a failure, ${open}`);
function ownOutcome(call: ToolCall, { metrics }: Pick<Snapshot, "metrics">): CallOutcome {
  if (call.error) return { state: "failed", why: "ended in an error" };
  const loss = evidenceLoss(call.result), reading = loss === null ? readAnswer(call) : null;
  if (reading === "failed") return { state: "failed", why: "returned an error" };
  if (call.problem) return unknown(name => `The step of ${name} recorded an error without ending in one, ${open}`);
  if (metrics.errorSpans === null) return unknown(name => `The trace does not say clearly which steps failed, so it is not known whether ${name} worked`);
  if (loss !== null) return unknown(name => `The results of ${name} ${loss}, ${open}`);
  if (reading === "hidden") return unknown(name => `The results of ${name} hold a hidden value, ${open}`);
  return reading === "unclear" ? MAY_REPORT : { state: "worked" };
}
/**
 * Many tools return an error as an ordinary result, so a healthy step is not enough to say that a call worked. Two steps
 * with one call ID may describe the same call, so a failure in one of them puts the other in doubt.
 */
export function callOutcome(call: ToolCall, snapshot: Pick<Snapshot, "metrics" | "tools">): CallOutcome {
  const outcome = ownOutcome(call, snapshot);
  if (outcome.state !== "worked") return outcome;
  const first = call.sameCallAs ?? call.spanId;
  const doubt = snapshot.tools.some(other => {
    if (other.spanId === call.spanId || (other.sameCallAs ?? other.spanId) !== first) return false;
    // An outer or inner step without a result of its own is common and says nothing against the call.
    return other.error || other.problem || evidenceLoss(other.result) === null && ownOutcome(other, snapshot).state !== "worked";
  });
  return doubt ? unknown(name => `Another step may describe ${name} and reports a problem, ${open}`) : outcome;
}
