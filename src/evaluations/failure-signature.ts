/**
 * Groups failures whose recorded fields and message text are the same. That shows the same error pattern, never the same cause.
 *
 * Comparing and showing are separate.
 * - Compared: agent, step, error class, error code, HTTP status and message text, exactly as given. In the message, only version 4
 *   and 7 UUIDs, hex of an ID's length and the digits of full ISO timestamps are replaced first. How such an ID was written (time
 *   zone, fraction, capitals) is still compared, since the format can be the failure. A time that a message says something took or
 *   timed out after ("timed out after 31 s") is left out, since it is measured anew in every run. See DURATION. Fields are never read
 *   out of a message.
 * - Shown: only words on the fixed SHOWN_WORDS list, and such a time as this run recorded it. Numbers become {number}, and the message stops at the first thing not on the
 *   list, which becomes {…}. So a secret with an unknown label, or none, is not shown: no rule has to recognise it. Names, classes
 *   and codes that could carry a value also become {…}. Groups can therefore look alike on the page; link to an example run.
 *
 * What this will NOT group, on purpose:
 * - Messages that differ in a number, amount, path, line number, name, email, URL, short ID, capitals, spacing or wording
 *   ("Order 249 not found" and "Order 18 not found"), in a time of 0, or in one that is
 *   not clearly how long something took ("Refund only within 24 hours"). An email stays because "postgresql@main.service" looks like one.
 * - Messages that differ in another kind of UUID, a UUID in braces, hex that reads as text, or a time that is not strict ISO.
 * - Failures with no message, or with one that mentions a credential or that the given redaction changes, unless the error code is on
 *   the short SPECIFIC_CODES list. Then no text is shown and the fields alone decide, so the hidden messages can differ. `messageUse`
 *   says so, and the page must too. The word list is broad: "duplicate key" and "maximum context length is 8192 tokens" count.
 * - Messages that were masked or cut short, hold "..." anywhere, lost characters in decoding, or are longer than MAX_MESSAGE.
 * - Runs whose steps do not form a complete tree, or whose first failing step is unclear.
 *
 * Remaining limits: a name is shown unless it looks like a command or mentions a credential among other words, so a secret inside
 * a plain name ("password_swordfish", "deploy swordfish") is shown. An error class ending in "Error" or similar is shown too. A
 * listed word is shown even if someone chose it as a secret and nothing near it says so. The key is a plain hash of the compared
 * text, so someone who holds a key can test guesses at a short secret: keep keys as private as the runs. These can share a group:
 * failures with the same vague text ("Something went wrong") and fields; messages that differ only in a version 4 UUID without
 * braces that names a component, in hex that encodes a reason as binary, or in a valid time that is itself the reason; and messages
 * cut short with nothing to show it.
 */
import { createHash } from "node:crypto";
import { UNAVAILABLE_EVIDENCE, type FailureGroup } from "./protocol";

/**
 * Marks such as "resolved" belong to a key. Raise this when a key could come to stand for other failures than before, because it
 * drops every mark. A change that only gives some failures new keys keeps the version, so that the marks of all others stay.
 */
export const SIGNATURE_VERSION = 1;
export const SIGNATURE_LIMITS = { MAX_MESSAGE: 16 * 1024, MAX_PATTERN: 512, MAX_NAME: 128, MAX_STEPS: 5000, MAX_FIRST_STEPS: 20 } as const;
export type UngroupedReason = "tooFewFields" | "tooLong" | "cutShort" | "unreadable" | "unclearStep" | "unclearField";
export interface FailureFields {
  errorClass: string | null;
  /** The code the provider or runtime reported as its own field, such as "ECONNREFUSED" or -32000. Never parsed from the message. */
  errorCode: string | number | null;
  httpStatus: number | null;
  message: string | null;
}
export interface Failure extends FailureFields { source: FailureGroup["source"]; agent: string; step: string }
export interface TraceStep extends FailureFields { id: string; parentId: string | null; name: string; startedAt: number | null; failed: boolean }
export interface GroupedFailure {
  grouped: true; key: string; signatureVersion: typeof SIGNATURE_VERSION; source: FailureGroup["source"];
  /** HIDDEN stands for a name, class or code that was compared but is not safe to show. */
  agent: string; step: string;
  /** Null when none was recorded. */
  errorClass: string | null; errorCode: string | null; httpStatus: number | null;
  /** "withheld" and "absent" groups share only the fields above. */
  messageUse: "compared" | "withheld" | "absent";
  /** The times that were left out of the comparison, as this run recorded them. Left out when there are none. */
  times?: string;
  /** For display only, never for comparing. Null unless `messageUse` is "compared". */
  pattern: string | null;
}
export type FailureSignature = GroupedFailure | { grouped: false; reason: UngroupedReason };
export type RedactText = (text: string) => string;

/** Stands for a name, class, code or text that was compared but is not shown. */
export const HIDDEN = "{…}";

const ungrouped = (reason: UngroupedReason): FailureSignature => ({ grouped: false, reason });

/**
 * Codes that name one failure by themselves, so they can group without a message. A list of what is allowed, because codes that say
 * nothing ("400", "BAD_REQUEST", "invalid_request_error", "unknown") cannot all be listed. Leave out any code with several reasons:
 * "card_declined" has many, and ENOENT is both a missing file and a missing program.
 */
const SPECIFIC_CODES = new Set(`
ECONNREFUSED ECONNRESET ECONNABORTED ETIMEDOUT ENOTFOUND EAI_AGAIN EHOSTUNREACH ENETUNREACH EPIPE EADDRINUSE ENOSPC ENOMEM EMFILE
context_length_exceeded insufficient_quota rate_limit_exceeded invalid_api_key model_not_found expired_card
`.trim().split(/\s+/));

// Only versions 4 and 7 are made per item. Others name things: 0000180d-0000-1000-8000-00805f9b34fb is a Bluetooth service.
const UUID = String.raw`(?<uuid>[0-9a-f]{8}-[0-9a-f]{4}-(?<version>[47])[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})`;
// A MongoDB ObjectId, a trace ID or MD5, a SHA-1 and a SHA-256.
const HEX = String.raw`(?<hex>[0-9a-f]{64}|[0-9a-f]{40}|[0-9a-f]{32}|[0-9a-f]{24})`;
// Strict, because a code can follow a time: "10:00:00-5001", "10:00:00,404". Years outside 2000 to 2099 are often stand-ins for "none".
const TIME = String.raw`(?<clock>(?<year>20\d\d)-(?<month>0[1-9]|1[0-2])-(?<day>0[1-9]|[12]\d|3[01])[T ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(?:\d{9}|\d{6}|\d{3}))?)(?<zone>Z|[+-](?:0\d|1[0-4]):(?:00|30|45))?(?!:)`;
const IDENTIFIERS = new RegExp(`(?<![A-Za-z0-9])(?:${UUID}|${TIME}|${HEX})(?![A-Za-z0-9])`, "gi");

/** True for hex that decodes to text, such as a bank reply. About one random ID in a hundred also matches, which costs a group. */
function hexReadsAsText(hex: string): boolean {
  const bytes = Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16));
  if (bytes.filter(byte => byte === 0 || byte >= 32 && byte < 127).length >= bytes.length * 0.7) return true;
  // "stream" accepts a last character that was cut in half.
  try { return !/\p{Cc}/u.test(new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true })); } catch { return false; }
}

/** Text as it is, or an identifier with only its form kept. As separate parts, a message that really says "{uuid}" cannot match one. */
type Part = string | { kind: "uuid" | "time" | "hex"; form: string } | { kind: "duration"; text: string };
/** Null when the match may name something or be the reason itself. It is then compared as text. */
function identifier(match: RegExpMatchArray, before: string): Part | null {
  const { uuid, version, clock, year, month, day, zone, hex } = match.groups!;
  if (clock) return Number(day) <= new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate() ? { kind: "time", form: clock.replace(/\d/g, "0") + (zone ?? "") } : null;
  const text = uuid ?? hex, form = text === text.toLowerCase() ? "lower" : text === text.toUpperCase() ? "upper" : null;
  if (form === null) return null;
  // Windows writes component IDs in braces: "Class not registered {72C24DD5-D70A-438B-8A42-98424B88AFB8}".
  if (uuid) return before === "{" ? null : { kind: "uuid", form: `${version} ${form}` };
  // Eight equal digits in a row mean a padded error code, such as ffffffffffffffff80070005.
  return /[a-f]/i.test(hex) && !/(.)\1{7}/i.test(hex) && !hexReadsAsText(hex) ? { kind: "hex", form: `${hex.length} ${form}` } : null;
}
function splitIdentifiers(text: string): Part[] {
  const parts: Part[] = [];
  let end = 0;
  for (const match of text.matchAll(IDENTIFIERS)) {
    const part = identifier(match, text[match.index - 1] ?? "");
    if (part === null) continue;
    parts.push(text.slice(end, match.index), part);
    end = match.index + match[0].length;
  }
  return [...parts, text.slice(end)];
}

const AMOUNT = String.raw`\d{1,9}(?:[.,]\d{1,9})?`;
// "5 m" may be metres and "3 days" a rule of the business, so both are compared as text. "1m30s" can only be a time.
const TIMED = String.raw`(?:\d{1,4}h(?:\d{1,2}m)?(?:\d{1,2}(?:\.\d{1,9})?s)?|\d{1,4}m\d{1,2}(?:\.\d{1,9})?s|${AMOUNT} ?(?:ns|us|µs|μs|ms|s|secs?|min|mins|h|hrs?|nanoseconds?|microseconds?|milliseconds?|millis|seconds?|minutes?|hours?))`;
const DURATION = new RegExp(String.raw`(?<![\w.,:#$€£+/-])${TIMED}(?:,? ${TIMED})*(?![\w/-]|[.,]\w)`, "g");
/** Only words that say how long something really took, or a timeout. "for 3 hours" and "within 24 hours" can be what the error is about. */
const TIME_BEFORE = /\b(?:timed out(?: after| in)?|time-?out(?: of| after| was)?|took|taken|waited(?: for)?|waiting(?: for)?|elapsed|deadline exceeded(?: after)?|(?:gave|giving) up after|(?:failed|aborted|killed) after|no (?:answer|reply|response) (?:after|in|within)|(?:try again|retry|retrying) (?:in|after))(?: about| around| approximately| more than)?[\s:=(~]{1,3}$/i;
const TIME_AFTER = /^\s?(?:elapsed|time-?out)\b/i;
/** The message is about the value itself, so another value is another error. */
const ABOUT_VALUE = /\b(?:invalid|unsupported|not (?:supported|allowed|valid)|must|do not|cannot set|unknown|exceeds|maximum|minimum|too (?:long|short|high|low|large|small)|at (?:least|most)|out of range)\b/i;
/** "503s" are several answers with the status 503, unless something timed out after that long. */
const STATUS_PLURAL = /\b[1-5]\d\ds\b/, TIMED_OUT = /\b(?:timed out (?:after|in)|time-?out (?:of|after)|took)[\s:=(~]{1,3}$/i, LISTED = /^(?:,| and| or| from|\/)/;
/** Takes out each time that says how long something took or could take. A time of 0 stays, because it is a wrong setting and not a slow run. */
function splitDurations(text: string): Part[] {
  const parts: Part[] = [];
  let end = 0;
  for (const match of text.matchAll(DURATION)) {
    const [found] = match, before = text.slice(Math.max(end, match.index - 60), match.index).replace(/\s+/g, " ");
    if (!/[1-9]/.test(found) || !TIME_BEFORE.test(before) && !TIME_AFTER.test(text.slice(match.index + found.length, match.index + found.length + 20))) continue;
    if (STATUS_PLURAL.test(found) && (/\s/.test(found) || !TIMED_OUT.test(before) || LISTED.test(text.slice(match.index + found.length)))) continue;
    parts.push(text.slice(end, match.index), { kind: "duration", text: found });
    end = match.index + found.length;
  }
  return [...parts, text.slice(end)];
}

/** The only words a pattern can show. Add plain failure words. Never add a word that introduces a value, such as "value" or "answer". */
const SHOWN_WORDS = new Set(`
a an the this that it its and or but not no of to in on at by for from with without while when after before because than as if into during
is are was were be been being has have had do does did can cannot can't could couldn't will would must should may might don't doesn't didn't isn't wasn't won't
abort aborted accept accepted access account action already amount another any api application argument arguments array attempt attempts available
bad balance bank blocked body bound busy call called calls cancel canceled cancelled card change changed charge check client close closed code column command complete completed
conflict connect connection connections constraint content context corrupt could count crashed create created currency customer data database deadlock declined delete deleted denied deployment
disabled disconnected disk does down duplicate empty end ended error errors exceeded execute execution exhausted exist existing exists exit exited expected expired external
fail failed failing fails failure fetch field fields file files filter finish finished first forbidden format found frozen full function gateway get getaddrinfo given got
handle handler header headers host incomplete incorrect index input insufficient integer internal interrupted invalid invoice item items job large last ledger length less limit limited line list load local lock locked long lost
many match maximum memory message method minimum missing model more most name need needed network new null number object one only open operation order orders out output overloaded
page parameter parameters parse partial payment pending permission permitted policy pool port previous process processed processing property provider put query queue quota
range rate read reading reason received record refund refunded refused reject rejected remote remove removed replied replica request requested requests required reset resource responded response result results retries retry returned reversed row rows rule run running
schema send sent server service size small some something space start started state status step stopped stream string supported syntax system table task temporarily temporary terminated text throttled time timed timeout times tool too transaction try type
unable unavailable undefined unexpected unhandled unknown unreachable unsupported update updated upstream used user valid validation version violated violates violation wait waiting went write writing wrong zero
key token tokens login auth authentication authorization unauthorized unauthenticated
HTTP API JSON SQL DNS TCP TLS SSL URL ID IP MCP SMS
EACCES EADDRINUSE ECONNABORTED ECONNREFUSED ECONNRESET EEXIST EHOSTUNREACH EISDIR EMFILE ENETUNREACH ENOENT ENOMEM ENOSPC ENOTDIR ENOTFOUND EPERM EPIPE ETIMEDOUT EAI_AGAIN
`.trim().split(/\s+/));
/** "Refund" is shown because "refund" is listed. "rEfUnD" is not, because odd capitals can carry a value. */
const isShownWord = (word: string) => SHOWN_WORDS.has(word) || /^[A-Z][a-z']*$/.test(word) && SHOWN_WORDS.has(word.toLowerCase());
const TOKEN = /^([("'`[]{0,2})(?:([A-Za-z]+(?:_[A-Za-z]+)?(?:'t)?)|[-+]?\d[\d.,]*(ms|s|%|[KMG]B)?)([)"'`\].,:;!?]{0,3})$/;

function shownPattern(parts: readonly Part[]): string {
  let shown = "";
  for (const part of parts) {
    for (const [piece] of typeof part === "string" ? part.matchAll(/\s+|\S+/g) : [[part.kind === "duration" ? part.text : `{${part.kind}}`]]) {
      const token = TOKEN.exec(piece);
      let next: string | null = null;
      if (typeof part !== "string") next = piece;
      else if (!piece.trim()) next = " ";
      else if (/^[-.,:;()[\]"'`]{1,2}$/.test(piece)) next = piece;
      else if (token && (token[2] === undefined || isShownWord(token[2]))) next = token[1] + (token[2] ?? `{number}${token[3] ?? ""}`) + token[4];
      if (next === null || shown.length + next.length > SIGNATURE_LIMITS.MAX_PATTERN - HIDDEN.length) return shown + HIDDEN;
      shown += next;
    }
  }
  return shown.trim();
}

/** "openai.RateLimitError" is shown as "{…}RateLimitError". Anything that is not the name of an error type is hidden. */
function shownClass(errorClass: string): string {
  const match = /^((?:[A-Za-z_$][\w$]{0,63}(?:\.|::|\/)){0,12})([A-Z](?:[A-Za-z]|\d(?!\d\d)){0,63}(?:Error|Exception|Failure|Fault|Timeout)|Error|Exception|Timeout)$/.exec(errorClass);
  return match ? (match[1] ? HIDDEN : "") + match[2] : HIDDEN;
}
/** Codes made of listed words ("card_declined", "E_WRITE"), up to three digits, or a JSON-RPC code. A four-digit code could be a PIN. */
function shownCode(errorCode: string): string {
  if (/^(?:-?\d{1,3}|-32\d{3})$/.test(errorCode) || SHOWN_WORDS.has(errorCode)) return errorCode;
  const words = errorCode.split(/[_-]/);
  return words.every((word, index) => index === 0 && words.length > 1 && /^(?:E|ERR)$/.test(word) || /^(?:[A-Z]?[a-z]+|[A-Z]+)$/.test(word) && SHOWN_WORDS.has(word.toLowerCase())) ? errorCode : HIDDEN;
}

/**
 * Decides when to show nothing at all and use the fields alone. Showing is already limited to SHOWN_WORDS, so a label missing here
 * costs a separate group, not a leak. Matched anywhere, even inside another word.
 */
const CREDENTIAL_PART = new RegExp([
  "sess|otp|pass|pasw|pswd|pwd|pword|secret|token|key|auth|cred|session|cookie|crypt|jwt|bearer|signature|mnemonic|seed|phrase|recover|unlock",
  "log[ _-]?[io]n|sign[ _-]?[io]n|verif|certif|licen[cs]e|private|security|wallet|nonce|[cx]srf|one[ _-]?time|(?:two|multi|2)[ _-]?factor|code[ _-]?word|pin[ _-]?(?:code|num)|(?:card|account)[ _-]?(?:num|no(?![a-z]))|redacted",
  "contrasena|clave|senha|kennwort|geheim|parola|wachtwoord|haslo|heslo|losenord|kodeord|adgangskode|salasana|jelszo|sifre",
].join("|"));
const CREDENTIAL_WORD = /(?<![a-z])(?:m?pins?|p[/.]w|psks?|pats?|mfa|2fa|tfa|cvvs?|cvcs?|csc|ssns?|sig|hmac|sas|iban|salt|pem|rsa|ssh|sudo|sso|saml)(?![a-z])|(?:pw|sid)s?(?![a-z])/;
/** "Unlock code: X" names a secret. "status code 404" does not. */
const SECRET_CODE = /(?<![a-z])(?<!(?:status|exit|error|response)[ _-]?)codes?(?![a-z])/;
function mentionsCredential(text: string): boolean {
  const plain = text.normalize("NFKD").replace(/\p{M}/gu, "");
  // Both forms are needed: "OTPCode" is found once split, and "OTPs" only while whole.
  const split = plain.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
  return [plain, split].some(form => { const lower = form.toLowerCase(); return CREDENTIAL_PART.test(lower) || CREDENTIAL_WORD.test(lower) || SECRET_CODE.test(lower); });
}

const MASK_WORD = "redact|filter|mask|hidden|truncat|cut|snip|clipped|omit|remov|elid|sanitiz|sanitis|scrub|censor|strip|suppress|withheld|unavailable|unserializable";
/** Marks left by tools that mask, shorten or fail to print a value: "***", "[Filtered]", "(truncated)", "[object Object]". */
const MASK = new RegExp(String.raw`\.{3}|\u2026|\*{3}|[xX]{4}|[\u2022\u25cf\u2588]{2}|[\[(<{][^\[\](){}<>]{0,40}(?<![a-z])(?:${MASK_WORD})[^\[\](){}<>]{0,40}[\])>}]|[\[<](?:object|array|function|circular)(?![a-z])[^\[\]<>]{0,40}[\]>]|[\[(<{]\+?\d{1,9} (?:more|char|byte)[^\[\](){}<>]{0,40}[\])>}]|__(?:${MASK_WORD})[a-z]*__`, "i");
const isCut = (text: string) => UNAVAILABLE_EVIDENCE.test(text) || MASK.test(text);
const isUnreadable = (text: string) => /\ufffd|\?{3}/.test(text);

const TRACEBACK = /(?<=\S)\s*Traceback \(most recent call last\):\s*\n/;
/**
 * LangChain records the error and, right behind it, the whole traceback of Python. Its lines of code change with every version, can
 * hold a secret, and are shortened with "...<53 lines>...", which looks as if the message had been cut. Only they are left out. The
 * errors that the traceback names stay, because one of them can be the cause. Those inside a group of errors stand behind a bar.
 */
export function withoutTraceback(message: string): string {
  const start = TRACEBACK.exec(message);
  return start ? [message.slice(0, start.index), ...message.slice(start.index + start[0].length).split("\n").map(line => line.replace(/^(?:\s*\| ?)+/, "")).filter(line => /^\S/.test(line) && !line.startsWith("Traceback ("))].join("\n") : message;
}
type MessageReading = { use: "compared"; compared: Part[]; pattern: string } | { use: "withheld" | "absent" } | { use: "refused"; reason: UngroupedReason };
function readMessage(recorded: string | null, redactText: RedactText): MessageReading {
  if (recorded === null || !recorded.trim()) return { use: "absent" };
  if (recorded.length > SIGNATURE_LIMITS.MAX_MESSAGE) return { use: "refused", reason: "tooLong" };
  const message = withoutTraceback(recorded);
  if (mentionsCredential(message) || redactText(message) !== message || /:\/\/[^\s/]*@/.test(message)) return { use: "withheld" };
  if (isUnreadable(message)) return { use: "refused", reason: "unreadable" };
  if (isCut(message)) return { use: "refused", reason: "cutShort" };
  const compared = splitIdentifiers(message).flatMap(part => typeof part === "string" && !ABOUT_VALUE.test(message) ? splitDurations(part) : [part]);
  // A message that is only an ID or a time says nothing about the failure. A bare "51" is compared, because it may be the reason.
  if (!compared.some(part => typeof part === "string" && /[\p{L}\p{N}]/u.test(part))) return { use: "absent" };
  return { use: "compared", compared, pattern: shownPattern(compared) };
}

/** False for a field that lost part of itself, since two different values could then look equal. */
const isWhole = (field: string, redactText: RedactText) =>
  field.length <= SIGNATURE_LIMITS.MAX_NAME && redactText(field) === field && !isCut(field) && !isUnreadable(field);

/**
 * Agent and step names are shown whole or not at all. A step can be named after a shell command, so among several words a credential
 * word, an option or shell syntax hides the name. A single identifier such as "reset_password" is shown.
 */
function shownName(name: string): string {
  const several = /\s/.test(name.trim());
  const mayCarryValue = /[\p{C}\p{Zl}\p{Zp}@=]|:\/\//u.test(name)
    || several && /(?:^|\s)[-\u2010-\u2015]{1,2}[^\s\p{Pd}]|[$|<>;`"\\]|&&|[^\s:]:[^\s:]/u.test(name)
    || mentionsCredential(name) && !(/^(?:[\p{L}\p{M}\p{N}_.-]|::)+$/u.test(name) && !/\d{3}/.test(name))
    || splitIdentifiers(name).length > 1 || /[0-9a-f]{8}-[0-9a-f]{4}-/i.test(name) || /(?:\d[^A-Za-z\d]{0,3}){8}\d/.test(name)
    // "S3UploadFailedError" is a name. Two or more groups of digits, or a long number, look like an ID or a key.
    || (name.match(/[A-Za-z0-9]{12,}/g) ?? []).some(run => /[A-Za-z]/.test(run) && /\d[A-Za-z]+\d|\d{6}/.test(run) || run.length >= 64);
  return mayCarryValue ? HIDDEN : name;
}

export function failureSignature(failure: Failure, redactText: RedactText): FailureSignature {
  const { source, agent, step, httpStatus } = failure;
  const errorClass = failure.errorClass?.trim() ? failure.errorClass : null;
  const errorCode = failure.errorCode === null || String(failure.errorCode).trim() === "" ? null : String(failure.errorCode);
  if (httpStatus !== null && !(Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 999)) return ungrouped("unclearField");
  if (![agent, step].every(name => name.trim() !== "" && isWhole(name, redactText))) return ungrouped("unclearField");
  if (![errorClass, errorCode].every(field => field === null || isWhole(field, redactText))) return ungrouped("unclearField");
  const message = readMessage(failure.message, redactText);
  if (message.use === "refused") return ungrouped(message.reason);
  const times = message.use === "compared" ? message.compared.flatMap(part => typeof part !== "string" && part.kind === "duration" ? [part.text] : []).join(" ") : "";
  const compared = message.use === "compared" ? message.compared.map(part => typeof part !== "string" && part.kind === "duration" ? { kind: part.kind } : part) : null;
  // BadRequestError with 400 covers "context is too long" and "unsupported parameter", so without text only a specific code will do.
  if (compared === null && (errorCode === null || !SPECIFIC_CODES.has(errorCode))) return ungrouped("tooFewFields");
  const key = createHash("sha256").update(JSON.stringify([`failure-signature:${SIGNATURE_VERSION}`, source, agent, step, errorClass, errorCode, httpStatus, message.use, compared])).digest("hex");
  return {
    grouped: true, key, signatureVersion: SIGNATURE_VERSION, source, agent: shownName(agent), step: shownName(step), httpStatus, messageUse: message.use,
    errorClass: errorClass && shownClass(errorClass), errorCode: errorCode && shownCode(errorCode), pattern: message.use === "compared" ? message.pattern : null,
    ...(times ? { times } : {}),
  };
}

/**
 * True when every parent is known and no step is its own ancestor. One unknown parent above all the steps is also fine: it belongs
 * to the caller's trace. Otherwise a step is missing, and it may be the one that failed first or link two that failed.
 */
function isCompleteTree(steps: readonly TraceStep[], byId: ReadonlyMap<string, TraceStep>): boolean {
  const unknown = new Set(steps.map(step => step.parentId).filter(id => id !== null && !byId.has(id)));
  if (unknown.size > 1 || unknown.size === 1 && steps.some(step => step.parentId === null)) return false;
  const reached = new Set<string>();
  for (const step of steps) {
    const path = new Set<string>();
    for (let at: TraceStep | undefined = step; at && !reached.has(at.id); at = at.parentId === null ? undefined : byId.get(at.parentId)) {
      if (path.has(at.id)) return false;
      path.add(at.id);
    }
    for (const id of path) reached.add(id);
  }
  return true;
}

/** The first failing step with no failing step anywhere below it, or several that tie for first or have no start time. Null when that is unclear. */
export function firstFailures(steps: readonly TraceStep[]): TraceStep[] | null {
  if (steps.length > SIGNATURE_LIMITS.MAX_STEPS) return null;
  const byId = new Map(steps.map(step => [step.id, step]));
  if (byId.size !== steps.length || !isCompleteTree(steps, byId)) return null;
  const failed = steps.filter(step => step.failed), aboveFailure = new Set<string>();
  for (const step of failed) for (let id = step.parentId; id !== null && !aboveFailure.has(id); id = byId.get(id)?.parentId ?? null) aboveFailure.add(id);
  const leaves = failed.filter(step => !aboveFailure.has(step.id));
  const first = leaves.reduce((earliest, step) => Math.min(earliest, step.startedAt ?? Infinity), Infinity);
  const candidates = leaves.filter(step => step.startedAt === null || step.startedAt === first);
  return candidates.length && candidates.length <= SIGNATURE_LIMITS.MAX_FIRST_STEPS ? candidates : null;
}

/** Steps that tie for the first failure must all agree. */
export function runFailureSignature(agent: string, steps: readonly TraceStep[], redactText: RedactText): FailureSignature {
  const candidates = firstFailures(steps);
  if (!candidates) return ungrouped("unclearStep");
  const signatures = candidates.map(({ name, errorClass, errorCode, httpStatus, message }) =>
    failureSignature({ source: "error", agent, step: name, errorClass, errorCode, httpStatus, message }, redactText));
  const [signature] = signatures;
  if (signatures.length === 1) return signature;
  return signature.grouped && signatures.every(item => item.grouped && item.key === signature.key) ? signature : ungrouped("unclearStep");
}
