import { canonicalJson } from "../../../../src/evaluations/validation-primitives";
import type { Rule } from "../../../../src/evaluations/protocol";
import { checkSentence } from "./check-text";

/** What only one side has. A list may hold the same entry twice. */
function without<T>(list: readonly T[], other: readonly T[], key: (item: T) => string): T[] {
  const rest = other.map(key);
  return list.filter(item => { const at = rest.indexOf(key(item)); if (at < 0) return true; rest.splice(at, 1); return false; });
}
export function listChanges(before: readonly string[], after: readonly string[]): { removed: string[]; added: string[] } {
  const same = (text: string) => text;
  return { removed: without(before, after, same), added: without(after, before, same) };
}
/** Every setting on its own line, so that a difference can be read without knowing how checks are stored. */
function settings(rule: Rule): string {
  return Object.entries(rule).filter(([name]) => name !== "kind").map(([name, value]) => `${name}: ${typeof value === "string" ? value : canonicalJson(value)}`).join("\n");
}
export interface CheckChanges { removed: string[]; added: string[]; details: Array<{ sentence: string; before: string; after: string }>; reordered: boolean }
/** Sentences are shortened, so two different checks can read the same. Those are listed as a changed detail. */
export function checkChanges(before: readonly Rule[], after: readonly Rule[]): CheckChanges {
  const removed = without(before, after, canonicalJson), added = without(after, before, canonicalJson), details: CheckChanges["details"] = [], gone: string[] = [], pairs = new Map<string, string>();
  for (const rule of removed) {
    const sentence = checkSentence(rule), at = added.findIndex(item => checkSentence(item) === sentence);
    if (at < 0) { gone.push(sentence); continue; }
    const [next] = added.splice(at, 1);
    pairs.set(canonicalJson(next), canonicalJson(rule));
    details.push({ sentence, before: settings(rule), after: settings(next) });
  }
  const lost = removed.filter(rule => ![...pairs.values()].includes(canonicalJson(rule)));
  const kept = without(before, lost, canonicalJson).map(canonicalJson), stayed = without(after, added, canonicalJson).map(rule => pairs.get(canonicalJson(rule)) ?? canonicalJson(rule));
  return { removed: gone, added: added.map(checkSentence), details, reordered: kept.some((item, index) => item !== stayed[index]) };
}
