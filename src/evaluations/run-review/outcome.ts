import { isNegative, pastForms, toolWords, trialsOf, words as nameWords } from "./wording";

export interface Failure { message: string; /** False when the text may be what the tool was asked to read, and not a failure to read it. */ sure: boolean }
export interface PartialFailure { failed: number; /** Null when the tool does not say how many there were. */ of: number | null; message: string | null }

const FAILED_STATE = /^(?:error|errored|exception)$/i, REFUSED_STATE = /^(?:fail|failed|failure|rejected|declined|denied|refused|timeout|timed_out)$/i, STOPPED_STATE = /^(?:cancell?ed|aborted|expired|voided)$/i;
/** These tools set such a state on purpose, so the state is their answer. */
const SETS_STATE = new Set(["reject", "decline", "deny", "refuse", "cancel", "close", "update", "set", "mark", "change", "void", "block", "revoke"]);
const MOVES_MONEY = /\b(?:pay|payment|charge|refund|transfer|transaction|checkout|purchase)\b/;
/** The answer of such a tool is a list of what is wrong with something else. */
const JUDGES_OTHERS = new Set(["validate", "validation", "verify", "check", "lint", "linter", "test", "tests", "inspect", "review", "scan", "audit", "analyse", "analyze", "diagnose", "diagnostics", "typecheck", "compile"]);
export const judgesOthers = (tool: string): boolean => nameWords(tool).some(word => JUDGES_OTHERS.has(word));
/** The answer of such a tool is a text that somebody else wrote. */
const READS_TEXT = new Set(["read", "search", "view", "browse", "open", "scan", "query", "grep", "cat", "tail", "log", "logs", "doc", "docs", "document", "documents", "page", "article", "file", "transcript", "email", "message", "messages", "ticket", "policy", "faq", "knowledge", "manual"]);
const NO_ERROR = /^(?:none|null|nil|no|false|0|ok|no errors?|n\/?a|-)?$/i;

const STATUS_WORDS = "bad request|unauthori[sz]ed|payment required|forbidden|not found|method not allowed|not acceptable|request timeout|conflict|gone|unprocessable(?: entity| content)?|locked|too many requests|internal server error|not implemented|bad gateway|service unavailable|gateway timeout";
const ERROR_TEXT = new RegExp(`^\\s*(?:(?:❌|✖|✗|⛔|🚫)|\\[(?:error|failed|failure)\\]|<(?:tool_use_)?error>|(?:[A-Z]\\w*)?(?:Error|Exception)\\s*(?:[:(\\-–]|$)|(?:error|exception)\\b\\s*(?:[:\\-–.!]|$|\\d|code\\b|occurred\\b|while\\b|executing\\b|calling\\b)|traceback\\b|fatal:|panic:`
  + `|an? (?:\\w{1,20} ){0,3}(?:error|exception) (?:has )?occurred|(?:https?|status(?: code)?)[ :]{0,2}[45]\\d\\d\\b|[45]\\d\\d:? (?:${STATUS_WORDS}|[a-z ]{0,30}error)\\b|(?:${STATUS_WORDS})\\s*(?:[:.!]|$))`, "i");
/** Clear in a short answer, and an ordinary beginning in a long text. */
const REFUSAL_TEXT = /^\s*(?:failed(?: to\b| with\b|\s*[:.!]|\s*$)|(?:request|operation|tool|tool call|call|connection|command|query|job) failed\b|(?:[\w'-]{1,30} ){1,4}failed\s*(?:[:.!]|$)|not (?:authori[sz]ed|authenticated|allowed|permitted|logged in|supported|implemented)\b|(?:access|permission) (?:is |was )?(?:denied|refused)\b|(?:(?:the )?(?:request|operation|connection|call|query|command) )?(?:has )?timed? ?out\b|(?:could not|couldn['’]t|unable to|cannot|can['’]t) [a-z]|connection (?:refused|reset|closed|error|failed|timed out)\b|invalid (?:api key|token|credentials?|request|input|arguments?|parameters?|id)\b|(?:[\w'-]{1,40} ){1,4}(?:was |is |does |could )?not (?:found|exist)\b\s*(?:[:.!,]|$)|no such \w+|rate limit(?:ed| exceeded| reached)?\b|quota exceeded\b|missing (?:required|api key|argument|parameter)\b)/i;
/** In capitals only, and only real codes: "Email sent" and "EVENT CREATED" are none. */
const ERROR_CODE = /^\s*E(?:CONN[A-Z]+|NOENT|ACCES|PERM|TIMEDOUT|SOCKETTIMEDOUT|EXIST|PIPE|AI_[A-Z]+|HOSTUNREACH|HOSTDOWN|NETUNREACH|NETDOWN|NOTFOUND|ADDRINUSE|ADDRNOTAVAIL|ISDIR|NOTDIR|NOTEMPTY|MFILE|NOSPC|NOMEM|BUSY|INVAL|ROFS|PROTO|IO|AGAIN)\b/;
const MAX_SHORT = 300;

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const words = (value: unknown): string | null => typeof value === "string" ? value.trim() || null : typeof value === "number" ? String(value) : Array.isArray(value) ? words(value[0]) : isObject(value) ? words(value.message) ?? words(value.detail) ?? words(value.reason) ?? words(value.text) ?? words(value.code) ?? words(value.type) : null;
const truthy = (value: unknown): boolean => value === true || typeof value === "string" && !NO_ERROR.test(value.trim()) || typeof value === "number" && value !== 0 || isObject(value) && Object.keys(value).length > 0 || Array.isArray(value) && value.length > 0;
const number = (value: unknown): number | null => typeof value === "number" ? value : typeof value === "string" && /^-?\d{1,6}$/.test(value.trim()) ? Number(value) : null;
const pick = (value: Record<string, unknown>, keys: readonly string[]): unknown => keys.map(key => value[key]).find(item => item !== undefined && item !== null);

const NONE_FAILED = /^\s*(?:0|no|zero|without)\s(?:[\w'-]{1,30}\s){0,3}(?:failed|failures?|errors?)\b/i;
/** "Locked" is how `lock_account` says that it worked, and "Connection closed" how `close_connection` does. */
function saysDone(tool: string, text: string): boolean {
  const { effect, verb } = toolWords(tool);
  return effect === "write" && verb !== null && text.length <= MAX_SHORT && !isNegative(text) && new RegExp(`^\\W{0,4}(?:[\\w'-]{1,30}\\s){0,3}(?:${pastForms(verb).join("|")})\\b`, "i").test(text);
}
/** "Email could not be sent" and "Account not locked". */
function saysNotDone(tool: string, text: string): boolean {
  const { effect, verb } = toolWords(tool);
  return effect === "write" && verb !== null && text.length <= MAX_SHORT && new RegExp(`^\\W{0,4}(?:[\\w'-]{1,30}\\s){0,4}(?:not|never|cannot)\\s(?:be\\s|been\\s)?(?:${pastForms(verb).join("|")})\\b`, "i").test(text);
}
function textFailure(tool: string, text: string): Failure | null {
  if (NONE_FAILED.test(text) || saysDone(tool, text)) return null;
  if (saysNotDone(tool, text)) return { message: text.trim(), sure: true };
  const short = text.trim().length <= MAX_SHORT, clear = ERROR_TEXT.test(text);
  if (!clear && !(short && (REFUSAL_TEXT.test(text) || ERROR_CODE.test(text)))) return null;
  const { effect } = toolWords(tool), quotes = nameWords(tool).some(word => READS_TEXT.has(word));
  return { message: text.trim(), sure: effect === "write" || !quotes && (effect === "unknown" || clear) };
}
function structuredFailure(tool: string, value: Record<string, unknown>, depth: number): Failure | null {
  const { effect, verb } = toolWords(tool), judges = nameWords(tool).some(word => JUDGES_OTHERS.has(word)), found = (message: string | null, sure = true): Failure => ({ message: message ?? "The tool reported an error", sure });
  const message = () => words(value.error) ?? words(value.message) ?? words(value.error_message) ?? words(value.errorMessage) ?? words(value.reason) ?? words(value.why) ?? words(value.detail) ?? words(value.code) ?? words(value.errors) ?? words(value.text) ?? words(value.body) ?? words(value.stderr);
  if (value.isError === true || value.is_error === true) return found(message() ?? words(value.content));
  // A record that was read may well hold its own error: a job with an ID, a state and the reason why it stopped.
  const record = effect === "read" && Object.keys(value).some(key => /^(?:id|state|name)$|_id$|[a-z]Id$/.test(key));
  if (truthy(value.error)) return found([...new Set([words(value.error), words(value.message)].filter(Boolean))].join(": ") || null, !record);
  const named = pick(value, ["error_message", "errorMessage", "error_code", "errorCode", "error_type", "errorType", "exception"]);
  if (truthy(named)) return found(message() ?? words(named), !record);
  if (truthy(value.errors) && typeof value.errors !== "number" && !judges) return found(words(value.errors) ?? words(Object.entries(value.errors as object).map(([key, item]) => `${key}: ${words(item) ?? "invalid"}`)[0]) ?? message(), !record);
  for (const key of ["success", "ok", "succeeded"]) if (value[key] === false || typeof value[key] === "string" && /^false$/i.test(value[key].trim())) return found(message() ?? `${key} is false`);
  // `{ "moved": false }` is how `move_lot` says no, and `{ "deleted": 0 }` may be.
  if (effect === "write" && verb) for (const key of [...pastForms(verb), "accepted", "applied", "completed", "delivered", "processed", "saved"]) if (Object.hasOwn(value, key) && (value[key] === false || value[key] === 0)) return found(message() ?? `${key} is ${value[key]}`, value[key] === false);
  const code = number(pick(value, ["statusCode", "status_code", "httpStatus", "http_status", "httpStatusCode"])) ?? (typeof value.status === "number" ? value.status : typeof value.code === "number" && (value.message !== undefined || value.error !== undefined) ? value.code : null);
  if (code !== null && code >= 400 && code < 600) return found([String(code), message()].filter(Boolean).join(": "));
  const exit = number(pick(value, ["exit_code", "exitCode", "returncode", "return_code"]));
  // `grep` and `diff` leave with 1 to say "nothing found", and they write no error.
  if (exit) return found([`exit code ${exit}`, words(value.stderr) ?? words(value.stdout)].filter(Boolean).join(": "), exit > 1 || !!words(value.stderr));
  for (const key of ["status", "result", "outcome", "state"]) {
    const state = typeof value[key] === "string" ? value[key].trim() : "";
    if (key !== "state" && FAILED_STATE.test(state) || effect === "write" && verb && !SETS_STATE.has(verb) && (REFUSED_STATE.test(state) || STOPPED_STATE.test(state) && MOVES_MONEY.test(nameWords(tool).join(" ")))) return found(message() ?? `${key} is ${state}`);
  }
  if (depth < 2) for (const key of ["data", "result", "response", "body", "output"]) {
    const inner = isObject(value[key]) ? structuredFailure(tool, value[key], depth + 1) : null;
    if (inner) return inner;
  }
  return null;
}
/**
 * What a tool's own answer says went wrong, or null when it reports no failure. Many tools return an error as an ordinary
 * result, so the step itself looks healthy. Reading an order whose state is "failed" is not a failure to read it, so such
 * a state counts only for tools that change something.
 */
export function reportedFailure(tool: string, value: unknown): Failure | null {
  if (typeof value === "string") return textFailure(tool, value);
  if (Array.isArray(value)) return value.length === 1 && isObject(value[0]) ? structuredFailure(tool, value[0], 1) : null;
  return isObject(value) ? structuredFailure(tool, value, 0) : null;
}

/**
 * "2 passed, 1 failed": the tool did its work, and what it looked at is bad. Test reports count the files first and the
 * tests last, and a long one has its counts at the end.
 */
export function testCounts(value: unknown, depth = 0): { passed: number; failed: number } | null {
  if (typeof value === "string") {
    const end = value.slice(-4000), last = (pattern: RegExp) => { const found = [...end.matchAll(pattern)].at(-1); return found ? Number(found[1]) : null; };
    const passed = last(/\b(\d{1,7}) (?:tests? )?pass(?:ed|ing|es)?\b/gi);
    return passed === null ? null : { passed, failed: last(/\b(\d{1,7}) (?:tests? )?fail(?:ed|ing|ures?|s)?\b/gi) ?? 0 };
  }
  if (!value || typeof value !== "object" || depth > 2) return null;
  const { passed, failed } = value as Record<string, unknown>;
  if (typeof passed === "number" && typeof failed === "number") return { passed, failed };
  for (const item of Object.values(value).slice(0, 20)) { const inner = testCounts(item, depth + 1); if (inner) return inner; }
  return null;
}

const itemFailed = (item: Record<string, unknown>) => item.success === false || item.ok === false || truthy(item.error) || typeof item.status === "string" && (FAILED_STATE.test(item.status) || REFUSED_STATE.test(item.status));
/** A tool that worked on several things and could not do them all. Nothing in the answer as a whole says so. */
export function partialFailure(tool: string, value: unknown): PartialFailure | null {
  if (toolWords(tool).effect === "read") {
    const counts = trialsOf(tool).length ? testCounts(value) : null;
    return counts?.failed ? { failed: counts.failed, of: counts.passed + counts.failed, message: typeof value === "string" && value.length <= MAX_SHORT ? value.trim() : null } : null;
  }
  if (typeof value === "string") {
    if (value.length > MAX_SHORT) return null;
    const share = /\b(\d{1,6}) (?:of|out of|\/) (\d{1,6})\b/i.exec(value), lost = /\b([1-9]\d{0,5}) (?:\w{1,20} )?(?:failed|bounced|rejected|skipped|refused|not (?:sent|printed|saved|updated|created))\b/i.exec(value);
    const short = share && Number(share[1]) < Number(share[2]) ? Number(share[2]) - Number(share[1]) : null;
    return lost ? { failed: Number(lost[1]), of: share ? Number(share[2]) : null, message: value.trim() } : short !== null && new RegExp(`\\b(?:${[...pastForms(toolWords(tool).verb ?? "do"), "sent", "saved", "updated", "created", "done", "processed", "succeeded", "completed", "ok"].join("|")})\\b`, "i").test(value) ? { failed: short, of: Number(share![2]), message: value.trim() } : null;
  }
  if (!value || typeof value !== "object") return null;
  for (const list of [value, ...Object.values(value), ...Object.values(value).filter(isObject).flatMap(item => Object.values(item))]) {
    if (!Array.isArray(list) || list.length < 2 || !list.every(isObject)) continue;
    const failed = list.filter(itemFailed);
    if (failed.length) return { failed: failed.length, of: list.length, message: words(failed[0].error) ?? words(failed[0].message) ?? words(failed[0].reason) };
  }
  if (!isObject(value)) return null;
  const failed = pick(value, ["failed", "failed_count", "failedCount", "num_failed", "failures", "error_count", "errorCount", "errors"]);
  const count = typeof failed === "number" ? failed : Array.isArray(failed) ? failed.length : 0;
  if (count <= 0) return null;
  const done = Object.entries(value).find(([key, item]) => typeof item === "number" && /^(?:succeeded|successful|success_?count|imported|created|updated|sent|deleted|processed|added|inserted|moved|renewed)$/i.test(key))?.[1] as number | undefined;
  return { failed: count, of: typeof value.total === "number" ? value.total : done === undefined ? null : done + count, message: Array.isArray(failed) ? words(failed[0]) : null };
}
