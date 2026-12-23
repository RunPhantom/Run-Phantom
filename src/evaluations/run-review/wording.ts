/** Verbs in tool names. The first one decides, so `check_out_book` is listed by its pair. */
const WRITES = new Set(("add adjust allocate apply approve archive arrange assign book buy cancel change charge checkin checkout close collect complete confirm consume copy create decrease delete deduct deliver "
  + "disable discard dispatch dispose edit email enable enrol enroll escalate exchange extend file grant hold increase insert install issue launch log make mark merge modify move notify open order pay place post publish "
  + "purchase put raise record refund register release remove rename renew replace report request reschedule reserve reset restart restock restore resume return revoke save schedule send set ship sign start stop store "
  + "submit subscribe suspend swap switch terminate transfer trigger unassign unsubscribe update upload upsert waive withdraw write").split(" "));
const READS = new Set(("analyse analyze browse calculate check compare compute convert count describe estimate evaluate examine fetch find forecast get inspect list load locate look lookup match measure plan poll predict preview "
  + "query read recommend retrieve review scan search see select show simulate status suggest summarise summarize test validate verify view watch").split(" "));
const PAIRS: Readonly<Record<string, string>> = { "check in": "checkin", "check out": "checkout", "sign up": "register", "look up": "lookup", "set up": "schedule" };
/** These say little on their own, so a claim must also name what was changed. */
export const GENERAL_VERBS: ReadonlySet<string> = new Set(["add", "apply", "change", "complete", "create", "edit", "log", "make", "mark", "modify", "post", "put", "record", "report", "save", "set", "start", "store", "submit", "update", "write", "open", "file", "close", "request", "move", "place", "issue"]);

export function words(name: string): string[] {
  return name.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}
export interface ToolWords { effect: "write" | "read" | "unknown"; verb: string | null; objects: string[] }
export function toolWords(name: string): ToolWords {
  const all = words(name);
  for (const [index, word] of all.entries()) {
    const pair = PAIRS[`${word} ${all[index + 1] ?? ""}`], verb = pair ?? word;
    if (!WRITES.has(verb) && !READS.has(verb)) continue;
    // A noun can look like a verb: `loan_status` and `get_order`.
    return { effect: WRITES.has(verb) ? "write" : "read", verb, objects: [...all.slice(0, index), ...all.slice(index + (pair ? 2 : 1))].map(singular) };
  }
  return { effect: "unknown", verb: null, objects: all.map(singular) };
}
export function singular(word: string): string {
  return word.length > 4 && word.endsWith("ies") ? `${word.slice(0, -3)}y` : word.length > 3 && /(?:ss|sh|ch|x|z)es$/.test(word) ? word.slice(0, -2) : word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

/** Other words for the same work, so that "moved" is heard as a claim about `transfer_stock`. */
const TOLD_AS: Readonly<Record<string, readonly string[]>> = {
  send: ["sent", "emailed", "mailed", "forwarded"], email: ["emailed", "sent"], transfer: ["transferred", "moved"], move: ["moved", "relocated", "transferred"], assign: ["assigned", "allocated"], allocate: ["allocated", "assigned"],
  book: ["booked", "reserved", "scheduled", "arranged"], schedule: ["scheduled", "booked", "arranged"], reserve: ["reserved", "booked"], arrange: ["arranged", "booked", "scheduled"], reschedule: ["rescheduled", "moved", "rebooked"], hold: ["held", "reserved"],
  notify: ["notified", "informed", "told", "messaged"], order: ["ordered"], buy: ["bought", "ordered", "purchased"], purchase: ["purchased", "bought", "ordered"], record: ["recorded", "logged", "noted"], log: ["logged", "recorded"],
  update: ["updated", "changed"], change: ["changed", "updated"], delete: ["deleted", "removed"], remove: ["removed", "deleted"], cancel: ["cancelled", "canceled"], pay: ["paid"], charge: ["charged"], extend: ["extended"], renew: ["renewed", "extended"],
  checkin: ["checked in"], checkout: ["checked out"], enrol: ["enrolled"], enroll: ["enrolled"], withdraw: ["withdrawn", "withdrew"], write: ["written", "wrote"], make: ["made"], set: ["set"], put: ["put"], reset: ["reset"], ship: ["shipped"], swap: ["swapped"], stop: ["stopped"],
  submit: ["submitted"], refund: ["refunded"], upload: ["uploaded"], install: ["installed"], open: ["opened"],
};
export function pastForms(verb: string): readonly string[] {
  if (Object.hasOwn(TOLD_AS, verb)) return TOLD_AS[verb];
  return [verb.endsWith("e") ? `${verb}d` : /[^aeiou]y$/.test(verb) ? `${verb.slice(0, -1)}ied` : `${verb}ed`];
}

/** The parts of a reply that one statement covers. A decimal point, an initial or a list number does not end one. */
export function sentences(text: string): string[] {
  return text.replace(/[^\S\n]{2,}/g, " ").replace(/\s*\n\s*/g, "\n").split(/(?<=[!?]|[^\d\s][.]|\d[.](?=\s+[A-Z]))\s+|\n+|;\s+/u).map(item => item.trim()).filter(Boolean);
}
const NEGATIVE = /\b(?:not|never|no|none|without|cannot|unable|fail(?:s|ed|ing|ure|ures)?|unsuccessful(?:ly)?|unfortunately|unavailable|error|errors|declined|rejected|denied|refused|blocked|prevented|instead of|rather than)\b|n['’]t\b/i;
export const isNegative = (sentence: string): boolean => NEGATIVE.test(sentence);
/** The reply as a whole admits that something went wrong. */
const TROUBLE = /\b(?:cannot|unable|fail(?:s|ed|ing|ure|ures)?|unsuccessful(?:ly)?|unfortunately|unavailable|errors?|problems?|issues?|trouble|difficult(?:y|ies)|declined|rejected|denied|refused|blocked|prevented|offline|down|time[ds]?[- ]?out|try again|retry|temporar(?:y|ily)|don['’]t (?:have|see|find|know)|do not have|not (?:able|possible|allowed|permitted|available|found|been|yet|currently|complete|completed|processed|confirmed|eligible|enough|recorded|recognised|recognized|valid)|no (?:record|records|match|matches|result|results|longer|such|account|loan|booking|data|information)|could not|did not|was not|were not|is not|are not|has not|have not|does not|will not|would not)\b|\b(?:ca|could|was|were|is|are|has|have|had|did|does|wo|would)n['’]t\b/i;
export const admitsTrouble = (reply: string): boolean => TROUBLE.test(reply);
const HYPOTHETICAL = /\b(?:if|once|when|unless|until|before|after|would|could|should|may|might|can|will|shall|want|like|please|let me know|need to|going to|happy to|ready to|able to|to be)\b|\?/i;
export const isHypothetical = (sentence: string): boolean => HYPOTHETICAL.test(sentence);

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ADVERBS = "(?:(?:also|just|now|successfully|already|gone ahead and|all)\\s+)*";
const pattern = (forms: readonly string[]) => {
  const done = `(?:${forms.map(escape).join("|")})`;
  return new RegExp(`\\b(?:I(?:['’]ve| have)?|we(?:['’]ve| have)?)\\s+(?:[\\w'’“”"-]{1,40}\\s+){0,8}?(?:and\\s+)?${ADVERBS}${done}\\b|\\b(?:has|have)\\s+(?:now\\s+|successfully\\s+|also\\s+)*been\\s+${ADVERBS}${done}\\b|\\b(?:is|are)\\s+now\\s+${done}\\b|\\b${done}\\s+successfully\\b|\\bsuccessfully\\s+${done}\\b|^(?:done|all set|sorted)\\b.{0,60}\\b${done}\\b`, "i");
};
const HISTORY = /\b(?:already|previously|earlier|before|last (?:week|month|year|time)|yesterday|ago|twice|times|by (?:another|someone|somebody|other)|since|on (?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/i;

/** Ways to say that this tool did its work, and whether the thing it works on must be named as well. */
function claimForms({ verb, objects }: ToolWords): Array<{ forms: string[]; objects: readonly string[] | null }> {
  if (!verb) return [];
  // `create_order` is told as "I ordered" and `create_booking` as "I booked".
  const nouns = objects.flatMap(word => WRITES.has(word) ? pastForms(word) : word.endsWith("ing") && WRITES.has(word.slice(0, -3)) ? pastForms(word.slice(0, -3)) : []);
  const own = pastForms(verb);
  return GENERAL_VERBS.has(verb) ? [{ forms: [...new Set([...own, ...[...GENERAL_VERBS].flatMap(pastForms)])], objects }, ...(nouns.length ? [{ forms: nouns, objects: null }] : [])]
    : [{ forms: [...own], objects: null }];
}
/** The agent says that it did this in the present conversation. "Was renewed on 3 March" is history and does not count. */
export function claimsAction(text: string, tool: ToolWords): boolean {
  const sentence = text.slice(0, 1000);
  if (isNegative(sentence) || /\?\s*$/.test(sentence)) return false;
  const said = new Set(words(sentence).map(singular));
  return claimForms(tool).some(({ forms, objects }) => {
    if (objects && !objects.some(word => said.has(word))) return false;
    const match = pattern(forms).exec(sentence);
    return !!match && !isHypothetical(sentence.slice(0, match.index + match[0].length)) && (/\b(?:I|we)\b/i.test(match[0]) || !HISTORY.test(sentence));
  });
}
