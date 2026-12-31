import { AFTER_QUESTION_MARK, isCount, namesCredential, REDACTED_VALUE, redactUrl, scrubKnownSecrets, STATE, URL_LOGIN, withoutEndMarks } from "../../verification/redaction";
import { redactNestedText } from "../../verification/serialization";
import { declaresOnly } from "../declared-fields";

/** Takes the place of a hidden value. The judge must not take the gap for a fault of the agent. */
export const WITHHELD = "(hidden from this review only, the tool received the real value)";
const PLACEHOLDER = /\[REDACTED\]|__REDACTED__/gi, MAX_DEPTH = 40;

const KNOWN = "(?:(?:your|my|new|access|refresh|auth|api|client|private|secret|session)[ _-]?){0,3}(?:passwords?|tokens?|secrets?|keys?)";
/** Nothing yet, the kind of a value, or a place for one: `|`, `null`, `string`, `Bearer ${token}`, `<password>`. Only known words, because `<x>` can be a password too. */
const NO_VALUE = new RegExp(`^(?:[|>*-]?[+-]?(?:\\\\{1,31}[nr]?)?|null|undefined|str(?:ing)?|number|int(?:eger)?|bool(?:ean)?|bearer|(?:bearer |basic )?(?:\\$?\\{${KNOWN}\\}|<${KNOWN}>))$`, "i");
/** A schema can hold a value in the words that describe a field. */
const SCHEMA_TEXT = /"(?:title|description|format|pattern|required|properties|patternProperties|\$defs|definitions)":/;
/** Whether a field with this name and value holds a credential. Without a value, whether it could. */
function isPrivate(field: string, value?: unknown): boolean {
  const name = field.trim().replace(/\s+/g, "_");
  if (!namesCredential(name)) return false;
  if (value === undefined) return true;
  const held = typeof value === "string" ? withoutEndMarks(value.trim()) : value;
  if (held === null || typeof held === "boolean" || typeof held === "string" && (NO_VALUE.test(held) || STATE.test(held))) return false;
  if (typeof held === "object" && (!Object.keys(held).length || declaresOnly(held) && !SCHEMA_TEXT.test(JSON.stringify(held)))) return false;
  return !isCount(name, held);
}
/**
 * `"password":` inside a text, also where the text is JSON within JSON and its quotes are escaped, and a name without quotes before
 * a value in quotes or brackets. A plain value behind a name without quotes is left to redactNestedText.
 */
const FIELD = /(\\{0,31}["'])([A-Za-z_][\w .-]{0,63})\1\]?\s{0,4}(?::|={1,3}>?)\s{0,4}|(?<![\w.]|[\w.]-)([A-Za-z_][\w.-]{0,63})[ \t]{0,4}(?::[ \t]{0,4}(?:str(?:ing)?|any)[ \t]{1,4}(?==))?(?::|={1,3}>?|\?\?|\|\|)[ \t]{0,4}(?=\\{0,31}["'`[{])/g;
const OPENING = /^(\\{0,31})(["'`])/;
/** Code behind a name in quotes: a variable that is called what it holds, the environment, or the `f` of an f-string. */
const CODE = new RegExp(`^(?:f|(?:[A-Za-z_]{1,40}\\.){0,4}${KNOWN};?|os\\.(?:environ|getenv)\\b.*|process\\.env\\..*)$`, "i");
/** How far a value goes that no quotes around its name prove to be data. */
const MAX_LOOSE = 4096;

/** Where a text ends that opens here, or -1. A quote closes it only when it is escaped as often as the one that opened it. */
function endOfText(text: string, from: number, [delimiter, escapes, quote]: RegExpExecArray): number {
  const start = from + delimiter.length;
  for (let at = text.indexOf(quote, start); at >= 0; at = text.indexOf(quote, at + 1)) {
    let slashes = 0;
    while (text[at - 1 - slashes] === "\\" && at - 1 - slashes >= start) slashes++;
    if (slashes === escapes.length) return at + 1;
  }
  return -1;
}
/** Where the value that begins here ends, or -1 when it was cut. */
function endOfValue(text: string, from: number): number {
  const open = OPENING.exec(text.slice(from, from + 40));
  if (open) return endOfText(text, from, open);
  if (text[from] !== "[" && text[from] !== "{") return from + (/^(?:(?!;[\s\\"':-]{0,8}[A-Za-z_][\w.-]{0,63}[\\"']{0,8}\s{0,4}[:=?|])[^,}\]\s"'\\]){1,2000}/.exec(text.slice(from, from + 2000))?.[0].length ?? 0);
  const close = text[from] === "[" ? "]" : "}";
  for (let at = from, depth = 0; at < text.length; at++) {
    if (text[at] === text[from]) depth++;
    else if (text[at] === close && --depth === 0) return at + 1;
    else if (text[at] === '"' || text[at] === "\\") {
      const inner = OPENING.exec(text.slice(at, at + 40)), end = inner?.[2] === '"' ? endOfText(text, at, inner) : at + 1;
      if (end < 0) return -1;
      at = end - 1;
    }
  }
  return -1;
}
function endOfLine(text: string, from: number): number { const end = text.indexOf("\n", from); return end < 0 ? text.length : end; }
/** What a field holds, as far as it can be read. */
function valueOf(raw: string): unknown {
  const open = OPENING.exec(raw);
  if (open) return raw.slice(open[0].length, -open[0].length);
  try { return JSON.parse(raw.replace(/\\{1,31}(?=")/g, "")); } catch { return raw; }
}
/** Whether the quote behind `name:` closes a text that ends there, as in `ask("Password: ")`. An apostrophe inside a word opens nothing. */
function closesText(text: string, name: number, value: number): boolean {
  const open = OPENING.exec(text.slice(value, value + 40)), before = text.slice(Math.max(0, name - 200), name);
  if (!open) return false;
  const line = before.slice(before.lastIndexOf("\n") + 1), [delimiter, escapes, quote] = open;
  let isOpen = false;
  for (let at = line.indexOf(quote); at >= 0; at = line.indexOf(quote, at + 1)) {
    if (line.slice(Math.max(0, at - escapes.length), at + 1) === delimiter && line[at - escapes.length - 1] !== "\\" && !(quote === "'" && /\w'\w/.test(line.slice(Math.max(0, at - 1), at + 2)))) isOpen = !isOpen;
  }
  return isOpen;
}
function maskFields(text: string): string {
  let out = "", kept = 0, named: { name: string; end: number } | null = null;
  FIELD.lastIndex = 0;
  for (let match = FIELD.exec(text); match; match = FIELD.exec(text)) {
    const from = match.index + match[0].length, isLoose = match[2] === undefined, name = match[2] ?? match[3];
    // In {"name":"password","value":"x"} the first field says what the second one holds.
    const label = named && /^[\s,]*$/.test(text.slice(named.end, Math.min(match.index, named.end + 20))) && name === "value" ? named.name : name;
    named = null;
    const isLabel = name === "name" || name === "key";
    // The value of a harmless field may be JSON with a secret of its own, so the search goes on inside it.
    if (!isLabel && !isPrivate(label) || isLoose && closesText(text, match.index, from)) continue;
    let to = isLoose ? endOfValue(text.slice(from, from + MAX_LOOSE), 0) : endOfValue(text, from);
    if (isLabel) { if (to > from && to - from < 100) named = { name: String(valueOf(text.slice(from, to))), end: to }; continue; }
    if (isLoose && to >= 0) to += from;
    // A value that was cut may go on to the end. In a sentence, a bracket or a quote without its partner ends with the line.
    if (to < 0) to = isLoose ? endOfLine(text, /^(?:\[\s*[["'{\d]|\{\s*["'}])/.test(text.slice(from, from + 40)) ? from + MAX_LOOSE : from) : text.length;
    const raw = text.slice(from, to), value = valueOf(raw);
    if (to === from || !isPrivate(label, value)) continue;
    if (!isLoose && (CODE.test(raw) || AFTER_QUESTION_MARK.test(text.slice(Math.max(0, match.index - 9), match.index)) && CODE.test(String(value)))) continue;
    const quote = OPENING.exec(raw)?.[0] ?? match[1] ?? "";
    out += text.slice(kept, from) + quote + REDACTED_VALUE + quote;
    kept = FIELD.lastIndex = to;
  }
  return out + text.slice(kept);
}

/** A line end, also one that was escaped because the text stands inside JSON. */
const LINE_END = /(\r?\n|(?:\\{1,31}r)?\\{1,31}n)/;
const BLOCK = /(?:^|[\s"'{,(])([A-Za-z_][\w.-]{0,63})["']?[ \t]{0,8}:[ \t]{0,8}[|>][+-]?\d?[+-]?[ \t]*(?:#.*)?$/;
const PARENT = /(?:^|[\s"'{,(])([A-Za-z_][\w.-]{0,63})["']?[ \t]{0,8}:[ \t]*(?:#.*)?$/;
const ITEM = /^(\s*(?:- +)?(?:["']?value["']?[ \t]*:[ \t]*)?)(["']?)([^\s"']*[^\s"':])\2[ \t]*$/;
const indentOf = (line: string) => /^[ \t]*/.exec(line)![0].length, isField = (line: string) => /^[ \t]*(?:- +)*["']?[\w.-]+["']?[ \t]*:/.test(line);
/** YAML puts a value on the lines below its name: a text behind `|` or `>`, or a list. */
function maskBlocks(text: string): string {
  const parts = text.split(LINE_END);
  for (let at = 0; at < parts.length; at += 2) {
    const tail = parts[at].slice(-200), block = BLOCK.exec(tail), parent = block ? null : PARENT.exec(tail), name = (block ?? parent)?.[1];
    if (!name || !isPrivate(name)) continue;
    const indent = indentOf(parts[at]), inside = /^[ \t]*(?:- +)*/.exec(parts[at])![0].length, isEscaped = parts[at + 1]?.startsWith("\\");
    for (let below = at + 2; below < parts.length; below += 2) {
      const line = parts[below];
      if (!line.trim()) continue;
      if (indentOf(line) <= indent && !(parent && indentOf(line) === indent && /^[ \t]*- /.test(line)) || indentOf(line) <= inside && isField(line) && inside > indent) break;
      const text = isEscaped ? /^[^"\\]*/.exec(line)![0] : line, item = ITEM.exec(text);
      if (block) parts[below] = /^\s*/.exec(text)![0] + REDACTED_VALUE + line.slice(text.length);
      // Below a sentence such as "To change your password:" a single word is a step to take.
      else if (item && (parts[at].slice(inside).replace(/^["']/, "").startsWith(name) || /\d/.test(item[3])) && isPrivate(name, item[3])) parts[below] = `${item[1]}${item[2]}${REDACTED_VALUE}${item[2]}${line.slice(text.length)}`;
      if (text !== line) break;
      at = below;
    }
  }
  return parts.join("");
}

/** A password can hold spaces and a cookie several values, so in `password: a b` more than one word is hidden. */
const PHRASE = /(?<![\w.]|[\w.]-)((?:proxy-)?authorization|x-api-key|api[_-]?key|password|passphrase)([ \t]{0,8}:[ \t]{0,8})(?![|>\s"'`[{\\])((?:(?!\\{1,31}[nr"']|[.!?](?:\s|$))[^\r\n\u2028\u2029,;"])+)/gi;
const COOKIE = /(?<![\w-])((?:set-)?cookie[ \t]{0,8}:[ \t]{0,8})(?=[\w.-]{1,200}=)[^\r\n\u2028\u2029"\\]+/gi;
/** In a sentence, "API key: open Settings" holds no key. */
const SPACED_KEY = /\b((?:api|access|private|secret) key[ \t]{0,4}[:=][ \t]{0,4})(?=\S{0,200}\d)[^\s,;"'\\]{6,}/gi;
const SCHEME = /\b([Bb]earer|BEARER|[Bb]asic|BASIC)(\s{1,8})(?=[\w+/.=~-]{0,200}(?:[\d=]|[a-z][A-Z]|[a-z]{17}))[\w+/.=~-]{8,}/g;
/** Any other name, also behind a dash or a colon: `--password=x`, `//host/:_authToken=x`. */
const BARE = /(?<![\w.]|[\w.]-)([A-Za-z_][\w.-]{0,63})([ \t]{0,4}(?::[ \t]{0,4}(?:str(?:ing)?|any)[ \t]{1,4}(?==))?(?:={1,3}>?|:|\?\?|\|\|)[ \t]{0,4})([^\s,;&"'`<>\\(){}[\]|=]+)/g;
/** Markdown and HTML: `**Password:** x`, `<b>Password:</b> x`. */
const MARKED = /((?:[A-Za-z]{1,20} )?[A-Za-z_][\w.-]{0,63})((?::(?:[*`]{1,3}|<\/\w{1,10}>)|(?:[*`]{1,3}|<\/\w{1,10}>)[ \t]?:)[ \t]{0,4}[*`]{0,3})([^\s*`<]+)/g;
/** Base64 that long can hold a token whose dots were lost. */
const LONG_WORD = /[\w.-]{257,}/g;

/** The value of a harmless field can hold the name of a secret, as in `url: //host/:_authToken=x`, so the search goes on inside it. */
function maskValues(text: string, pattern: RegExp): string {
  let out = "", kept = 0;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const [whole, name, , value] = match, end = match.index + whole.length, from = end - value.length;
    if (!isPrivate(name, value)) { pattern.lastIndex = from; continue; }
    out += text.slice(kept, from) + REDACTED_VALUE; kept = end;
  }
  return out + text.slice(kept);
}
function maskNamed(text: string): string {
  const masked = maskBlocks(maskFields(text)).replace(COOKIE, `$1${REDACTED_VALUE}`).replace(SPACED_KEY, `$1${REDACTED_VALUE}`).replace(SCHEME, `$1$2${REDACTED_VALUE}`)
    .replace(PHRASE, (match, name: string, colon: string, value: string) => isPrivate(name, /^[^\s),]*/.exec(value)![0]) ? `${name}${colon}${REDACTED_VALUE}` : match);
  return redactNestedText(maskValues(maskValues(masked, MARKED), BARE), isPrivate);
}
/** In JSON inside a text, a line ends with the two characters `\n`, and the `n` would become a part of the next name. Every rule takes these for spaces. */
const SPACES = "\u2028\u2029\u205f", BREAK = /(\\{1,31})([nrt])/g, SHOWN_BREAK = /(\u2000{1,31})([\u2028\u2029\u205f])/g;
const showBreaks = (text: string) => text.replace(BREAK, (_match, slashes: string, letter: string) => "\u2000".repeat(slashes.length) + SPACES["nrt".indexOf(letter)]);
const hideBreaks = (text: string) => text.replace(SHOWN_BREAK, (_match, slashes: string, space: string) => "\\".repeat(slashes.length) + "nrt"[SPACES.indexOf(space)]);

function maskText(raw: string): string {
  let text = scrubKnownSecrets(raw).replace(LONG_WORD, word => word.includes("eyJ") ? REDACTED_VALUE : word).replace(/\bwss?:\/\/[^\s<>"']+/gi, url => redactUrl(url));
  // Both readings, because in `C:\token=x` the `\t` is no tab.
  text = maskNamed(text);
  const shown = showBreaks(text);
  if (shown !== text) text = hideBreaks(maskNamed(shown));
  return text.replace(URL_LOGIN, `$1${REDACTED_VALUE}@`);
}
/** Hides keys, passwords and similar values wherever they stand in what is about to be sent. Whatever goes to a model from here is masked by these rules. */
export function mask<T>(value: T, note = WITHHELD, depth = 0): T {
  if (typeof value === "string") return maskText(value).replace(PLACEHOLDER, note) as T;
  if (!value || typeof value !== "object") return value;
  if (depth > MAX_DEPTH) return note as T;
  if (Array.isArray(value)) return value.map(item => mask(item, note, depth + 1)) as T;
  const { name, key: label } = value as Record<string, unknown>, named = name ?? label;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, isPrivate(key, item) || key === "value" && typeof named === "string" && isPrivate(named, item) ? note : mask(item, note, depth + 1)])) as T;
}
