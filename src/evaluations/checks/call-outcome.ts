import type { Snapshot, ToolResultEvidence } from "../protocol";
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
const plainWords = (text: string) => text.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replaceAll("’", "'");
const keyWords = (key: string) => plainWords(key).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const setOf = (text: string): ReadonlySet<string> => new Set(text.split(" "));
const ERROR_WORDS = setOf("err error errors exception exceptions fail failed failure failures fault faults"), STATE_WORDS = setOf("status state outcome"), SUCCESS_WORDS = setOf("success ok succeeded successful completed processed accepted approved applied delivered saved done sent executed captured issued valid authorized eligible allowed");
/** Fields in which a tool speaks about its own work. Others, such as a title, hold what it worked on. */
const WARNINGS = setOf("warning warnings"), SAYING = setOf("message msg detail details reason info text content output result response body data value warning warnings note notes summary answer reply explanation observation");
const has = (words: readonly string[], set: ReadonlySet<string>) => words.some(word => set.has(word));
const isError = (key: string) => has(keyWords(key), ERROR_WORDS), isState = (key: string) => /^(?:result|(?:\w+_)?code)$|statusCode$/i.test(key) || has(keyWords(key), STATE_WORDS);
const POSITIVE = /^(?:ok|okay|success|succeeded|successful|approved|complete|completed|done|accepted|paid|sent|created|processed|delivered|saved)$/i;
const NOTHING = /^(?:0+|none|null|nil|no|false|n\/?a|-)?$/i;
/** `False` is how Python prints a refusal. `None` is how it prints that a tool returns nothing. */
const saysNo = (value: unknown): boolean => value === false || value === 0 || typeof value === "string" && /^\s*(?:false|no?|0)\W*$/i.test(value);
const isErrorCode = (value: unknown): boolean => (typeof value === "number" || typeof value === "string") && /^\s*[45]\d\d\s*$/.test(String(value));
/** Where an SDK or a protocol keeps the answer of a tool. Other fields of a tool that only reads belong to what it read. */
const WRAPPERS = setOf("content output result data response body value kwargs lc_kwargs structuredContent messages message detail text error errorText stderr observation");
/** The frame around an answer can be wrapped once more by these. A list of messages is no frame. */
const FRAMES = setOf("output result data response value kwargs lc_kwargs");
/** Any sign of a refusal, in a short state or in a sentence. It never proves a failure, and it is enough not to claim a success. */
const NEGATIVE = new RegExp("\\b(?:fail\\w*|err(?:or|ors|ored)?|exceptions?|declin\\w*|reject\\w*|denied|refused|refusal|unable|cannot|not|never|no such|\\w+n't|time ?d? ?out|timeout|unavailable|invalid|cancel\\w*|abort\\w*|expired|unauthori[sz]ed|forbidden|sorry|oops|bad (?:gateway|request)"
  + "|insufficient|unsuccessful\\w*|(?:is|are|was|were|went) down|blocked|voided|impossible|problem|issue with|went wrong|try again|permission required|incomplete|partial(?:ly)?|ko|nok|already exists|restricted|violat\\w*|no (?:\\w+ ){1,2}(?:was|were|has|have|is|are))\\b|^\\s*0 \\w+", "i");
/** What contradicts a success that is stated beside it. */
const CONTRADICTION = /\b(?:fail\w*|declin\w*|reject\w*|denied|refused|unable|went wrong|timed? ?out|timeout|insufficient|invalid|forbidden|blocked|expired|unavailable|cancel\w* by|sorry)\b/i;
/** A single word under a name of its own, such as `"refund": "failed"`. */
const BAD_WORD = /^\s*(?:fail(?:ed|ure)?|declined|rejected|denied|refused|error|unsuccessful)\W*$/i;
const NO_PROBLEM = /\b(?:no|0|zero|without(?: any)?|not any) (?:\w+ ){0,2}?(?:err(?:or|ors)|fail(?:ed|s|ure|ures)?|problems?|exceptions?|issues?)\b/gi;
/** A Python or LangChain value that was printed instead of being sent as JSON. */
const PRINTED_FAILURE = /\bstatus\s*=\s*['"]error['"]|['"]?\b(?:success|ok|succeeded)\b['"]?\s*[:=]\s*false\b|['"]\w*(?:error|exception)\w*['"]\s*:\s*(?!\s|none\b|null\b|false\b|['"]{2}|0\b|\[\]|\{\})|\bis_?error['"]?\s*[:=]\s*true\b|^\s*Traceback \(most recent call last\)|<title>[^<]{0,200}(?:error|\b[45]\d\d\b|bad gateway|unavailable)|^\s*exit (?:code|status):? [1-9]/im;
/** The same print when all went well. */
const PRINTED_NOTHING = /['"]?\w{0,40}(?:error|exception)\w{0,40}['"]?\s*[:=]\s*(?:none\b|null\b|false\b|''|"")/gi;
const MAX_NODES = 2_000, MAX_DEPTH = 10, SHORT_ANSWER = 160;

const isMessage = (value: Fields): boolean => Object.hasOwn(value, "tool_call_id") || Object.hasOwn(value, "role") || value.type === "tool" || value.type === "tool_result" || value.type === "function_call_output";
const isBlock = (value: Fields): boolean => isMessage(value) || typeof value.type === "string" && ["text", "content", "data", "source", "output"].some(key => Object.hasOwn(value, key));
/** The state of a message only says that the function returned. */
const saysSuccess = (value: unknown): boolean => isObject(value) && !isMessage(value) && Object.entries(value).some(([key, item]) => (key === "success" || key === "ok") && item === true || isState(key) && typeof item === "string" && POSITIVE.test(item.trim()));
/** The frame around an answer says that the tool failed, whatever the answer reads like. */
const markedFailed = (value: Fields): boolean => value.isError === true || value.is_error === true || value.type === "error-text" || value.type === "error-json" || value.type === "tool-error" || value.state === "output-error"
  || value.status === "error" && isMessage(value);

function textsOf(value: unknown, into = new Set<string>(), depth = 0): Set<string> {
  if (typeof value === "string") into.add(value);
  else if (value && typeof value === "object" && depth < MAX_DEPTH) for (const item of Object.values(value)) textsOf(item, into, depth + 1);
  return into;
}

/** `frame` is true as long as this is the answer itself. `fine` means that it states a success. `rows` are data that a tool returned. */
interface Place { key: string; depth: number; frame: boolean; fine: boolean; rows: boolean }
type Read = { loss: string } | { loss: null; reading: Reading };
const results = new WeakMap<ToolResultEvidence, { tool: string; read: Read }>();
/** A check that counts calls compares every reading of the steps, and each one copies the steps. The copies share the result, so it is read once. */
function readOnce(call: ToolCall): Read {
  const known = call.result && results.get(call.result);
  if (known?.tool === call.name) return known.read;
  const loss = evidenceLoss(call.result), read = loss === null ? { loss, reading: readResult(call) } : { loss };
  if (call.result) results.set(call.result, { tool: call.name, read });
  return read;
}
function readResult(call: ToolCall): Reading {
  const tool = call.name, { effect, verb, objects } = toolWords(tool), changes = effect !== "read" && !judgesOthers(tool);
  const own = [...verb ? pastForms(verb) : [], ...objects.flatMap(pastForms)], done = new Set([...SUCCESS_WORDS, ...own]);
  const anyOf = (list: readonly string[]) => [...new Set(list)].map(word => word.replace(/[^\w ]/g, "")).filter(Boolean).join("|");
  const ownWords = verb ? new RegExp(`\\b(?:${anyOf([verb, ...pastForms(verb)])})\\b`, "gi") : null, didIt = own.length ? new RegExp(`\\b(?:${anyOf(own)})\\b`, "i") : null;
  const startsDone = verb ? new RegExp(`^\\W*(?!(?:no|not|none|0)\\b)(?:\\w+ ){0,3}(?:${anyOf(pastForms(verb))})\\b`, "i") : null;
  const denial = new RegExp(`\\b(?:not|never|\\w+n't|cannot|unable to|fail(?:ed|ure|s)?(?: to)?)(?:\\W+\\w+){0,2}?\\W+(?:${anyOf([...verb ? [verb] : [], ...objects, ...done])})\\b`, "i");
  // A tool often repeats what it was given, such as the reason "not as described". That says nothing about the outcome.
  const given = textsOf(evidenceLoss(call.arguments) === null ? call.arguments!.value : null);
  let nodes = 0, failed = false, unclear = false, hidden = false;
  /** `"error_code": "00"` says that all went well, and a tool that stores an error returns it. */
  const withoutOwnErrors = (value: unknown): unknown => isObject(value) ? Object.fromEntries(Object.entries(value).filter(([key, item]) => {
    if (typeof item !== "string" || !isError(key)) return true;
    const stored = given.has(item) && item.trim() !== "";
    unclear ||= stored;
    return !stored && !NOTHING.test(item.trim());
  })) : value;
  const readText = (value: string, { key, fine: stated, rows }: Place): void => {
    if (holdsMask(value) && (!stated || key === "" || isState(key) || isError(key))) hidden = true;
    if (rows || key !== "" && given.has(value) && !isState(key) && !isError(key)) return;
    const words = keyWords(key), state = isState(key), warns = has(words, WARNINGS);
    if (key.toLowerCase() === "stderr") { if (reportedFailure(tool, value)) unclear = true; return; }
    if (key !== "" && !state && !isError(key) && !has(words, SAYING)) { if (changes && BAD_WORD.test(value)) unclear = true; return; }
    if (PRINTED_FAILURE.test(value) || reportedFailure(tool, value)) { unclear = true; return; }
    if (!changes) return;
    if (effect === "unknown" && !state && value.length > SHORT_ANSWER) return;
    const said = plainWords(value.replace(PRINTED_NOTHING, " ")).replace(NO_PROBLEM, " ");
    const fine = stated || !!startsDone?.test(said);
    if (fine && !state && !warns ? denial.test(said) || CONTRADICTION.test(ownWords ? said.replace(ownWords, " ") : said) : NEGATIVE.test(ownWords ? said.replace(ownWords, " ") : said) || denial.test(said)) unclear = true;
  };
  const statesSuccess = (value: unknown): boolean => saysSuccess(value) || isObject(value) && !isMessage(value) && own.some(word => value[word] === true);
  const visit = (value: unknown, place: Place): void => {
    const { key, depth, frame, fine, rows } = place;
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) { unclear = true; return; }
    const about = key.toLowerCase() === "success" || key.toLowerCase() === "ok";
    if (!rows && (saysNo(value) && !/code$/i.test(key) || value === null && about) && (about || changes && (key === "" || isState(key) || has(keyWords(key), done)))) unclear = true;
    if (!rows && changes && isState(key) && isErrorCode(value)) unclear = true;
    if (typeof value === "string") {
      if (/^\s*[[{"]/.test(value)) try { visit(JSON.parse(value), { ...place, depth: depth + 1, frame: false }); return; } catch { /* Ordinary text. */ }
      readText(value, place);
    } else if (Array.isArray(value)) {
      const items = value.filter(isObject), data = rows || effect === "unknown" && value.length > 1 && items.length === value.length && !items.some(isBlock);
      if (items.length && items.length === value.length && items.every(item => item.success === false || item.ok === false)) unclear = true;
      for (const item of value) visit(item, { ...place, depth: depth + 1, frame: frame && value.length === 1, rows: data });
    } else if (isObject(value)) {
      if (markedFailed(value)) { if (frame) failed = true; else unclear = true; }
      if (!rows && reportedFailure(tool, withoutOwnErrors(value))) unclear = true;
      const stated = fine || statesSuccess(value);
      for (const [name, item] of Object.entries(value)) {
        if (changes && !rows && isError(name) && item && !(typeof item === "string" && NOTHING.test(item.trim())) && !(typeof item === "object" && !Object.keys(item).length)) unclear = true;
        if (changes || WRAPPERS.has(name) || name === "success" || name === "ok") visit(item, { key: name, depth: depth + 1, frame: frame && FRAMES.has(name), fine: stated, rows });
        else if (holdsMask(item) && (!stated || isState(name) || isError(name))) hidden = true;
      }
    }
  };
  const answer = call.result!.value, plain = withoutOwnErrors(unwrapResult(answer));
  visit(answer, { key: "", depth: 0, frame: true, fine: false, rows: false });
  if (failed) return "failed";
  const failure = reportedFailure(tool, withoutOwnErrors(answer)) ?? reportedFailure(tool, plain);
  // "Error: disk full - alert sent" is what an alert says, and the alert was sent.
  const contradicted = statesSuccess(plain) || isError(tool) || typeof plain === "string" && !!didIt?.test(plain);
  if (failure?.sure && changes && !contradicted) return "failed";
  return failure || unclear || !(effect === "unknown" && Array.isArray(plain)) && partialFailure(tool, plain) ? "unclear" : hidden ? "hidden" : "clear";
}

const unknown = (why: (call: string) => string): CallOutcome => ({ state: "unknown", why });
const open = "so it is not known whether it worked";
const MAY_REPORT = unknown(name => `The result of ${name} may report a failure, ${open}`);
function ownOutcome(call: ToolCall, { metrics }: Pick<Snapshot, "metrics">): CallOutcome {
  if (call.error) return { state: "failed", why: "ended in an error" };
  const read = readOnce(call), { loss } = read, reading = read.loss === null ? read.reading : null;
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
    return other.error || other.problem || readOnce(other).loss === null && ownOutcome(other, snapshot).state !== "worked";
  });
  return doubt ? unknown(name => `Another step may describe ${name} and reports a problem, ${open}`) : outcome;
}
