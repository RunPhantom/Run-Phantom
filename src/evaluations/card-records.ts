import type { Snapshot, ToolArgumentEvidence, ToolResultEvidence } from "./protocol";

/**
 * Most names of a credential say nothing about what stands under them, so the value is hidden whatever it is. A card is different:
 * only its number and its code are secret, and both are digits. `credit_card_12: {"brand": "visa", "last_four": "9212"}` holds neither.
 * Every name and every value has to fit here. Whatever does not, such as `number`, `code` or a name of a person, keeps all of it hidden.
 */
const NAME = /^credit[-_]?cards?(?:[-_]?([0-9]{1,11}))?$/i, WORDS = /^(?:type|kind|source|brand|network|funding|status)$/i, LAST_FOUR = /^last[-_]?(?:4|four)$/i;
/** `credit_card` is the one word with a mark inside. Others, such as `tok_visa`, can be keys. */
const PLAIN = /^(?:[a-z]{1,12}(?: [a-z]{1,12})?|(?:credit|debit)[-_]card)$/i, FOUR_DIGITS = /^[0-9]{4}$/;
/** The shortest card number has 12 digits, and the name and all last digits together could be the parts of one. */
const MAX_DIGITS = 11;

/** Whether the value under this name is a record about a card, or a list of them, without its number and its code. */
export function isCardRecord(name: string, value: unknown): boolean {
  const named = NAME.exec(name);
  if (!named || !value || typeof value !== "object") return false;
  let digits = named[1]?.length ?? 0;
  return (Array.isArray(value) ? value : [value]).every(record => !!record && typeof record === "object" && !Array.isArray(record) && Object.entries(record).every(([field, item]) => {
    if (LAST_FOUR.test(field)) return FOUR_DIGITS.test(String(item)) && typeof item !== "object" && (digits += 4) <= MAX_DIGITS;
    return typeof item === "string" && (field === "id" ? item === name : WORDS.test(field) && PLAIN.test(item));
  }));
}

/**
 * What only a model judge may read in the place of evidence that was hidden. It is kept beside the snapshot and never in it, because
 * snapshots are saved, shared and quoted. A snapshot that was saved and read again has none, and its judge is told that it was hidden.
 */
const forJudge = new WeakMap<ToolArgumentEvidence | ToolResultEvidence, ToolArgumentEvidence | ToolResultEvidence>();
export function keepForJudge<T extends ToolArgumentEvidence | ToolResultEvidence>(hidden: T, read: T): void { forJudge.set(hidden, read); }
export const readForJudge = <T extends ToolArgumentEvidence | ToolResultEvidence>(evidence: T | undefined): T | undefined => evidence && (forJudge.get(evidence) as T | undefined ?? evidence);
/** An experiment is saved before its checks run, and they read it from the database. This takes along what only its judge may read. */
export function carryForJudge(snapshot: Snapshot): (saved: Snapshot) => void {
  const kept = snapshot.tools.flatMap(({ spanId, arguments: args, result }) => [args, result].some(part => part && forJudge.has(part)) ? [{ spanId, args: readForJudge(args), result: readForJudge(result) }] : []);
  return ({ tools }) => {
    for (const { spanId, args, result } of kept) for (const tool of tools) if (tool.spanId === spanId) {
      if (args && tool.arguments?.status === "redacted") keepForJudge(tool.arguments, args);
      if (result && tool.result?.status === "redacted") keepForJudge(tool.result, result);
    }
  };
}
