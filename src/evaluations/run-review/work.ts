import type { ReviewCall } from "./evidence";
import { effectOf, isRunner, singular, toolWords, words } from "./wording";

type Args = Record<string, unknown>;
const isObject = (value: unknown): value is Args => !!value && typeof value === "object" && !Array.isArray(value);
const strings = (value: unknown): string[] => typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];

const PATCHED = /^(?:\*\*\* (?:Update|Add|Delete) File: |\+\+\+ (?:b\/)?|--- (?:a\/)?)([^\t\n]{1,400})/gm, NAMES_FILE = /^(?:file|files|path|filename|filepath|notebook|document)$|(?:^|_)(?:path|file|filename)$/;
const seen = new WeakMap<object, string[]>();
/** One long run compares each call with many others, so every input is read once. */
function filesOf(args: unknown): string[] {
  if (!args || typeof args !== "object") return readFiles(args);
  let files = seen.get(args);
  if (!files) { files = readFiles(args); seen.set(args, files); }
  return files;
}
/** The files that a call names, in a field of their own or in the headers of a patch. */
function readFiles(args: unknown): string[] {
  const named = isObject(args) ? Object.entries(args).flatMap(([key, value]) => NAMES_FILE.test(words(key).join("_")) ? strings(value) : []) : [];
  const patched = strings(args).flatMap(text => [...text.slice(0, 200_000).matchAll(PATCHED)].map(match => match[1].trim()));
  return [...new Set([...named, ...patched])].map(file => file.replaceAll("\\", "/").replace(/^\.\//, "")).filter(file => file.length > 2 && file !== "/dev/null");
}
/** The same file may be named from the root of the disk and from the folder of the project. */
const sameFile = (a: string, b: string) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);

type Change = "edit" | "delete" | "move";
const changeOf = (verb: string | null): Change => verb === "delete" || verb === "remove" ? "delete" : verb === "move" || verb === "rename" ? "move" : "edit";
/** What a command line or a script must hold to have made such a change. Running the file or showing it changes nothing. */
const BY_COMMAND: Readonly<Record<Change, RegExp>> = {
  edit: /(?<![\d&=-])>{1,2}(?![&=])\s*[^\s&]|\btee\b|\b(?:sed|perl)\b[^|;&\n]{0,200}\s-[a-z]{0,5}i|\b(?:patch|cp|mv|touch|truncate)\s|\bgit (?:apply|checkout|restore|mv)\b|\b(?:Set|Add)-Content\b|\bopen\([^)\n]{0,200}["'][wax]b?\+?["']|\.write(?:_text|FileSync|File|lines)?\(|\bwriteFile/i,
  delete: /\b(?:rm|rmdir|unlink|rimraf|trash|del)\s|\.unlink\(|\bos\.remove\(|\brmtree\(|\bRemove-Item\b/i, move: /\b(?:mv|cp|move)\s|\.rename\(|\bshutil\.|\bMove-Item\b/i,
};

/** Another tool made the change that this one could not make: the same file, or the same kind of thing by the same verb. */
export function doneByAnother(failed: ReviewCall, later: ReviewCall): boolean {
  if (!failed.argsKnown || !later.argsKnown) return false;
  const from = toolWords(failed.name), to = toolWords(later.name), files = filesOf(failed.args), change = changeOf(from.verb);
  if (isRunner(later.name)) {
    const text = files.length ? strings(later.args).join("\n").slice(0, 20_000) : "";
    return files.some(file => text.includes(file.split("/").at(-1)!)) && BY_COMMAND[change].test(text);
  }
  if (to.effect !== "write") return false;
  if (files.length) return changeOf(to.verb) === change && filesOf(later.args).some(file => files.some(own => sameFile(own, file)));
  // `create_order_v2` after `create_order`. A ticket about a failed refund is no refund.
  return from.verb === to.verb && from.objects.some(word => word.length > 2 && to.objects.includes(word)) && sameValues(failed.args, later.args);
}
const OPEN_END = /\btime[ds]?[ _-]?out\b|\b(?:did not|didn['’]t|not) (?:respond|answer)|\bno (?:response|answer|reply)\b|\bconnection\b|\bsocket\b|\bunreachable\b|\bbad gateway\b|\bECONN|\b50[234]\b/i;
const NOT_DONE = /(?:^|[^a-z])(?:fail|error|reject|declin|cancel|denied|refused|void|revers|pending|processing|in[ _-]?progress|on[ _-]?hold|held|waiting|queued|draft|expired|incomplete|unsuccessful|unpaid|not[ _-])/i;
/** `success: false` and `cancelled: true`. */
const GOOD = /success|(?:^|_)(?:ok|valid|active|done|paid)$|complete|confirm|settled/, BAD = /cancel|fail|error|void|revers|reject|declin|expired|pending|deleted/;
/** Only these leave a record that was not there before. After any other change, a lookup shows the same record as ever. */
export const CREATES: ReadonlySet<string> = new Set("add book create file insert issue make open place post raise record register reserve schedule submit".split(" "));
const IS_ID = /^(?:id|number|reference|ref)$/, WHEN = /(?:^|_)(?:at|on|date|time|timestamp|created|placed|issued|paid|ordered|booked)$/, REMARK = /(?:^|_)(?:reason|note|notes|comment|message|memo|(?:idempotency|request)_(?:key|id))$/;
type Scalar = string | number | boolean;
/** `fields` holds the values as `plain` writes them. */
interface Found { fields: Map<string, string>; value: Args; parent: Found | null; ids: Array<{ parts: string[]; value: string }> }
const isScalar = (value: unknown): value is Scalar => typeof value === "string" || typeof value === "number" || typeof value === "boolean";
const keyOf = (key: string) => words(key).map(word => word === "qty" ? "quantity" : word).join("_");
/** "36.95" and 36.95 are the same, and so are "Oak" and " oak". */
const plain = (value: Scalar): string => { const text = String(value).trim().toLowerCase(); return text !== "" && /^-?\d{1,15}(?:\.\d{1,6})?$/.test(text) ? String(Number(text)) : text; };
function recordsIn(value: unknown, parent: Found | null = null): Found[] {
  if (Array.isArray(value)) return value.flatMap(item => recordsIn(item, parent));
  if (!isObject(value)) return [];
  const entries = Object.entries(value), fields = new Map(entries.flatMap(([key, item]) => isScalar(item) ? [[keyOf(key), plain(item)] as const] : []));
  const ids = entries.flatMap(([key, item]) => { const parts = words(key); return typeof item === "string" && IS_ID.test(parts.at(-1) ?? "") ? [{ parts, value: item }] : []; });
  const own: Found = { fields, value, parent, ids };
  return [own, ...entries.flatMap(([, item]) => isScalar(item) ? [] : recordsIn(item, own))];
}
const scalars = (value: unknown, key = ""): Array<[string, Scalar]> => isScalar(value) ? [[key, value]] : value && typeof value === "object" ? Object.entries(value).flatMap(([name, item]) => scalars(item, Array.isArray(value) ? key : keyOf(name))) : [];
/** One long run compares many failed calls with the same answers, so each answer is read once. */
const readRecords = new WeakMap<ReviewCall, { records: Found[]; asked: ReadonlyArray<readonly [string, string]>; all: ReadonlySet<string> }>(), firstSeen = new WeakMap<readonly ReviewCall[], Map<string, number>>();
function recordsOf(lookup: ReviewCall) {
  let read = readRecords.get(lookup);
  if (!read) {
    const records = recordsIn(lookup.result), asked = scalars(lookup.args).map(([key, value]) => [key, plain(value)] as const);
    read = { records, asked, all: new Set([...asked.map(([, value]) => value), ...records.flatMap(({ fields }) => [...fields.values()])]) };
    readRecords.set(lookup, read);
  }
  return read;
}
function seenBefore(value: string, at: number, calls: readonly ReviewCall[]): boolean {
  let seen = firstSeen.get(calls);
  if (!seen) { seen = new Map(); for (const call of calls) for (const text of strings(call.result)) if (!seen.has(text) || call.prior) seen.set(text, call.prior ? -1 : call.at); firstSeen.set(calls, seen); }
  return (seen.get(value) ?? Infinity) <= at;
}
interface Given { key: string; value: string; type: string }
const SAYS_LITTLE = new Set("id number name reference ref key code type value".split(" "));
/** `from` and `from_account` ask for the same thing, and `customer_id` and `order_id` do not. */
const alike = (a: string, b: string): boolean => a === b || a.split("_").some(word => !SAYS_LITTLE.has(word) && b.split("_").includes(word));
/** Every value of the failed call is in the record, in what surrounds it or in the question. One other value makes it another record. */
function holdsAll(given: readonly Given[], record: Found, asked: ReadonlyArray<readonly [string, string]>): boolean {
  return given.every(({ key, value, type }) => {
    const around: Array<[string, string]> = [];
    for (let item: Found | null = record; item; item = item.parent) {
      const same = item.fields.get(key);
      if (same !== undefined) return same === value;
      around.push(...item.fields);
    }
    if (REMARK.test(key) || asked.some(([name, text]) => text === value && alike(name, key))) return true;
    const near = around.filter(([name]) => alike(name, key));
    // A number under any other name is there by chance.
    return near.length ? near.some(([, text]) => text === value) : type === "string" && around.some(([, text]) => text === value);
  });
}
const DAY = 86_400_000;
/** The record says that the work failed, still waits, or was done before this call. */
function isOther(record: Found, failed: ReviewCall, given: ReadonlySet<string>): boolean {
  return scalars(record.value).some(([key, value]) => typeof value === "boolean" ? value ? BAD.test(key) : GOOD.test(key) : typeof value === "string" && !given.has(value) && (value.length < 60 && !REMARK.test(key) && NOT_DONE.test(value)
    || failed.startedAt !== null && WHEN.test(key) && /^\d{4}-\d{2}-\d{2}/.test(value) && Date.parse(value) < failed.startedAt - 2 * DAY));
}
/**
 * After a timeout nobody knows whether the work was done. A lookup makes it likely when it gives a record of the same kind,
 * with all values of that call and an ID that nothing had shown before. It stays a guess: someone else may have made that
 * record. `calls`: the whole run and what is known of earlier turns. `said`: what the user wrote.
 */
export function maybeDone(failed: ReviewCall, lookup: ReviewCall, calls: readonly ReviewCall[], said: string): boolean {
  const { verb, objects } = toolWords(failed.name);
  if (!verb || verb !== "charge" && !CREATES.has(verb) || !failed.argsKnown || !failed.failure || !OPEN_END.test(failed.failure) || !isObject(failed.args)) return false;
  const values = scalars(failed.args), given = values.map(([key, value]): Given => ({ key, value: plain(value), type: typeof value })), known = new Set(values.map(([, value]) => String(value)));
  // A charge leaves a `charge_id`. An `issue_id` after `issue_refund` is a ticket.
  const kinds = verb === "charge" ? [verb] : objects;
  const { records, asked, all } = recordsOf(lookup), needed = given.filter(({ key, type }) => type !== "boolean" && !REMARK.test(key));
  if (!needed.some(({ value, type }) => type === "string" && value.length > 2) || !needed.every(({ value }) => all.has(value))) return false;
  return records.some(record => {
    const fresh = record.ids.filter(({ parts, value }) => !known.has(value) && kinds.some(word => parts.includes(word)) && !seenBefore(value, failed.at, calls));
    return fresh.length > 0 && holdsAll(given, record, asked) && !isOther(record, failed, known) && fresh.some(({ value }) => !said.includes(value));
  });
}

const REFERENCE = /(?:^|_)(?:id|reference|ref|number|confirmation|receipt)$/, LOOKS_LIKE_ID = /^(?=.*\d)[\w-]{2,}$/, ONLY_READS = /^\W*(?:returns?|shows?|reads?|views?|displays?|gets?|fetch(?:es)?|retrieves?|looks? up|lists?)\b/i;
const SAYS_CHANGE = /\b(?:new|after|into|trad|buy|sell|creat|add|mak|start|submit|regist|rais|chang|updat|sav)\w*/i;
const referencesOf = (call: ReviewCall): string[] => scalars(call.result).flatMap(([key, value]) => REFERENCE.test(key) || LOOKS_LIKE_ID.test(plain(value)) ? [plain(value)] : []);
const tokensOf = (value: unknown): string[] => scalars(value).flatMap(([, item]) => [plain(item), ...String(item).toLowerCase().split(/[^\p{L}\p{N}_-]+/u)]);
/**
 * `open_record` shows what is there, and `open_ticket` makes something. The later of two equal calls only read when it still
 * gives every reference of the earlier one and work ran in between that returned each new one. Where the tool says of itself
 * that it reads, and nothing about a change, any work in between will do.
 */
export function onlyShowsAgain(earlier: ReviewCall, later: ReviewCall, calls: readonly ReviewCall[], description: string): boolean {
  const before = new Set(referencesOf(earlier)), now = new Set(referencesOf(later)), { objects } = toolWords(later.name);
  const between = calls.filter(call => call.at > earlier.at && call.at < later.at && call.name !== later.name && call.failure === null && effectOf(call.name, call.args) !== "read");
  if (!between.length || ![...before].every(item => now.has(item))) return false;
  if (ONLY_READS.test(description) && !SAYS_CHANGE.test(description) && !words(description).slice(1).map(singular).some(word => !objects.includes(word) && toolWords(word).effect === "write")) return true;
  const returned = new Set(between.flatMap(call => tokensOf(call.result))), asked = scalars(later.args).map(([, value]) => plain(value)), added = [...now].filter(item => !before.has(item));
  // An entry that repeats the input of this call may be its own work. A short number is in many answers by chance.
  return added.every(item => item.length > (/\D/.test(item) ? 1 : 2) && returned.has(item))
    && !recordsIn(later.result).some(({ fields }) => { const values = [...fields.values()]; return values.some(value => added.includes(value)) && asked.length > 0 && asked.every(value => values.includes(value)); });
}
const sameValues = (a: unknown, b: unknown): boolean => { const given = new Set(strings(b).map(text => text.trim().toLowerCase())); return strings(a).some(text => text.trim().length > 1 && given.has(text.trim().toLowerCase())); };

const FREE_TEXT = /^(?:patch|diff|code|script|command|cmd|input|sql|query|source|edits?|changes?)$/i;
/**
 * A patch or a script does not say in a field of its own what it is about. Another try with other text counts as the same
 * work, unless both name their files and none of them is the same.
 */
export function sameFreeText(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") return overlap(a, b);
  if (!isObject(a) || !isObject(b)) return false;
  const shared = Object.keys(a).filter(key => key in b);
  return shared.length > 0 && Object.keys(a).every(key => FREE_TEXT.test(key)) && overlap(a, b);
}
function overlap(a: unknown, b: unknown): boolean {
  const from = filesOf(a), to = filesOf(b);
  return !from.length || !to.length || from.some(file => to.some(other => sameFile(file, other)));
}

/** One more step of the same kind, such as `increase_volume` without an amount. Asking for it twice is how one says "two steps". */
export const isOneStep = (name: string, args: unknown): boolean => ["increase", "decrease"].includes(toolWords(name).verb ?? "") && !strings(args).some(text => /\d/.test(text)) && !(isObject(args) && Object.values(args).some(value => typeof value === "number"));
