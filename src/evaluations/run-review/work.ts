import type { ReviewCall } from "./evidence";
import { isRunner, toolWords, words } from "./wording";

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
const OPEN_END = /\btime[ds]?[ _-]?out\b|\b(?:did not|didn['’]t|not) (?:respond|answer)|\bno (?:response|answer|reply)\b|\bconnection\b|\bsocket\b|\bunreachable\b|\bgateway\b|\bECONN|\b50[234]\b/i, NOT_DONE = /\b(?:fail|error|reject|declin|cancel|denied|refused|void|revers)/i;
const records = (value: unknown): Args[] => Array.isArray(value) ? value.flatMap(records) : isObject(value) ? [value, ...Object.values(value).flatMap(records)] : [];
/**
 * After a timeout nobody knows whether the work was done, and a lookup can prove that it was: it gives a new record of the
 * same kind, with an ID that the failed call did not have, and with the values of that call.
 */
export function foundDone(failed: ReviewCall, lookup: ReviewCall): boolean {
  if (!failed.argsKnown || !failed.failure || !OPEN_END.test(failed.failure) || !isObject(failed.args)) return false;
  const { objects } = toolWords(failed.name), given = Object.values(failed.args), known = new Set(strings(failed.args)), numbers = given.filter(value => typeof value === "number");
  const about = strings([lookup.args, lookup.result]), target = given.some(value => typeof value === "string" && value.length > 2 && about.includes(value));
  return target && records(lookup.result).some(record => {
    const id = Object.entries(record).some(([key, value]) => { const parts = words(key); return typeof value === "string" && !known.has(value) && /^(?:id|number|reference|ref)$/.test(parts.at(-1) ?? "") && objects.some(word => parts.includes(word)); });
    return id && numbers.every(value => Object.values(record).includes(value)) && !Object.values(record).some(value => typeof value === "string" && NOT_DONE.test(value));
  });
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
