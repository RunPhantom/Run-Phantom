import { readTranscript, type GenerationView, type TranscriptMessage } from "./agent-transcript";
import { normalizeEvaluationInput, UNAVAILABLE_EVIDENCE, type AgentContext, type AgentMessage, type CaseResult, type Snapshot } from "./protocol";

export const MAX_SYSTEM_PROMPT_BYTES = 32 * 1024;
export const MAX_CONVERSATION_BYTES = 24 * 1024;
const MAX_MESSAGES = 80, MAX_CALLS = 1000, MAX_SIDE_CHARACTERS = 2000;
const encoder = new TextEncoder();
const size = (text: string) => encoder.encode(text).byteLength;
type Clean = (text: string) => { redacted: boolean };

interface Entry extends TranscriptMessage { at: number | null; first: boolean }
/** One conversation with the model. An agent can hold several, for example a small one that only classifies the request. */
interface Thread {
  prompt: string; entries: Entry[]; lastAt: number | null;
  /** Another part of the agent reused this conversation and added its own messages after `shared` of them. */
  fork?: { shared: number };
}
interface Call { prompt: string; messages: TranscriptMessage[]; at: number | null }
/** Comparing conversations of one trace is quadratic at worst, and it runs on the thread that answers every request. */
const MAX_COMPARISONS = 2_000_000;
class TooManyComparisons extends Error {}
let comparisons = 0;
const same = (left: TranscriptMessage, right: TranscriptMessage) => {
  if (++comparisons > MAX_COMPARISONS) throw new TooManyComparisons();
  return left.role === right.role && left.key === right.key;
};
const text = (content: string) => normalizeEvaluationInput(content).trim();
const isUserText = (entry: TranscriptMessage) => entry.role === "user" && !entry.tool;
const lastWhere = (entries: readonly Entry[], test: (entry: Entry) => boolean): number => entries.map(test).lastIndexOf(true);
/** A clock in the instructions says nothing about the rules. Any other number can be one. */
const withoutTimes = (prompt: string) => prompt.replace(/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?|\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\b/g, "0");

/** The same instructions, also when a part of them such as the time or retrieved text changes from call to call. */
function samePrompt(left: string, right: string): boolean {
  if (left === right) return true;
  const shorter = Math.min(left.length, right.length);
  let start = 0, end = 0;
  while (start < shorter && left[start] === right[start]) start++;
  while (end < shorter - start && left[left.length - 1 - end] === right[right.length - 1 - end]) end++;
  return start + end >= 0.6 * Math.max(left.length, right.length);
}
/** How many messages of `next` repeat this conversation: all of it, its first part, or its end when old messages were dropped. */
function overlap(before: readonly TranscriptMessage[], next: readonly TranscriptMessage[]): number {
  for (let start = 0; start < before.length; start++) {
    const left = before.length - start, length = Math.min(left, next.length);
    if (start !== 0 && length !== left) continue;
    let index = 0;
    while (index < length && same(next[index], before[start + index])) index++;
    if (index === length) return length;
  }
  return 0;
}
function best(threads: readonly Thread[], messages: readonly TranscriptMessage[], fits: (thread: Thread) => boolean = () => true): { thread: Thread; repeated: number } | null {
  let found: { thread: Thread; repeated: number } | null = null;
  // On a tie the later conversation wins, because it is the one that was still going on.
  for (const thread of threads) { const repeated = overlap(thread.entries, messages); if (repeated && repeated >= (found?.repeated ?? 0) && fits(thread)) found = { thread, repeated }; }
  return found;
}
function threadsOf(calls: readonly Call[]): Thread[] {
  const threads: Thread[] = [];
  const extend = (thread: Thread, { prompt, messages, at }: Call, repeated: number) => {
    // The agent wrote its text in the call before, and so before the tools that call used.
    for (const message of messages.slice(repeated)) thread.entries.push({ ...message, at: message.role === "assistant" ? thread.lastAt : at, first: false });
    thread.prompt = prompt; thread.lastAt = at;
  };
  for (const call of calls) {
    const { prompt, messages, at } = call;
    if (!messages.length) continue;
    const own = best(threads, messages, thread => samePrompt(thread.prompt, prompt));
    if (own) { extend(own.thread, call, own.repeated); continue; }
    const opened: Thread = { prompt, lastAt: at, entries: messages.map(message => ({ ...message, at, first: true })) }, other = best(threads, messages);
    if (other) {
      const added = messages.slice(other.repeated);
      // It only read the messages, for example to check them.
      if (!added.length) continue;
      if (!added.some(isUserText) && other.repeated === other.thread.entries.length) { extend(other.thread, call, other.repeated); continue; }
      opened.fork = { shared: other.repeated };
    }
    threads.push(opened);
  }
  return threads;
}

type Later = Entry & { side?: true };
interface Conversation { earlier: Entry[]; later: Later[] }
/** The request as a person wrote it, which can stand in a field of a structured input. */
function requestTexts(graded: string | null): string[] {
  if (graded === null) return [];
  return [...new Set(textsIn(graded).map(text))].filter(Boolean);
}
/** Where the graded input stands in this conversation, or -1. */
function askedAt({ entries }: Thread, requests: readonly string[]): { at: number; exact: boolean } {
  const exact = (entry: Entry | undefined) => !!entry && isUserText(entry) && requests.includes(text(entry.content));
  const holds = (entry: Entry | undefined) => !!entry && isUserText(entry) && requests.some((request, index) => (index === 0 || request.length >= 8) && text(entry.content).includes(request));
  const last = lastWhere(entries, entry => entry.first && isUserText(entry));
  if (exact(entries[last]) || holds(entries[last])) return { at: last, exact: exact(entries[last]) };
  const opening = lastWhere(entries, entry => entry.first && exact(entry)), at = opening >= 0 ? opening : entries.findIndex(exact);
  return { at, exact: at >= 0 };
}
/** Adds what a second conversation about the same request holds beyond the first, or returns false when a message may be new or old. */
function merge(later: Later[], other: readonly Entry[]): boolean {
  const known = later.slice(), used = new Set<number>(), said = other.filter(entry => !entry.tool);
  for (const [index, entry] of said.entries()) {
    const match = known.findIndex((item, at) => !used.has(at) && same(item, entry));
    if (match < 0) { later.push(entry); continue; }
    used.add(match);
    if (index === said.length - 1 && isUserText(entry) && known.slice(match + 1).some(item => !item.tool)) return false;
  }
  return true;
}
/** Puts the messages around the graded input, or returns null when their order or their speaker would be a guess. */
function conversationOf(threads: readonly Thread[], graded: string | null, firstToolAt: number | null): Conversation | null {
  if (!threads.length) return { earlier: [], later: [] };
  const requests = requestTexts(graded), placed = threads.filter(thread => !thread.fork).map(thread => ({ thread, ...askedAt(thread, requests) }));
  let main = placed.filter(item => item.exact);
  if (!main.length) {
    // Several calls can wrap the request. The one that ends last wrote the reply.
    const holding = placed.filter(item => item.at >= 0), end = Math.max(...holding.map(({ thread }) => thread.lastAt ?? Infinity));
    main = holding.filter(({ thread }) => (thread.lastAt ?? Infinity) === end);
  }
  if (!main.length && threads.length === 1) main = [{ thread: threads[0], at: lastWhere(threads[0].entries, entry => entry.first && isUserText(entry)), exact: false }];
  if (!main.length || main.length > 1 && !main.every(item => item.exact)) return null;

  const oldest = main[0].thread, sides = main.map(({ thread, at, exact }) => ({ earlier: thread.entries.slice(0, Math.max(at, 0)),
    // The model can receive more than the input that was recorded for the run, such as retrieved text around it. Tool calls
    // and results of this run are steps of their own, except those that the first call already had before any step ran.
    later: thread.entries.slice(exact ? at + 1 : Math.max(at, 0)).filter(entry => !entry.tool || entry.first && thread === oldest && (firstToolAt === null || (entry.at ?? 0) < firstToolAt)) }));
  sides.sort((a, b) => b.earlier.length - a.earlier.length);
  const { earlier } = sides[0], later: Later[] = [...sides[0].later];
  for (const other of sides.slice(1)) {
    if (!other.earlier.every((entry, index) => same(entry, earlier[earlier.length - other.earlier.length + index])) || !merge(later, other.later)) return null;
  }

  const said = main.flatMap(({ thread }) => thread.entries.filter(isUserText));
  for (const thread of threads) {
    if (main.some(item => item.thread === thread)) continue;
    const own = thread.entries.slice(thread.fork?.shared ?? 0).filter(entry => !entry.tool), users = own.filter(isUserText), known = users.filter(entry => said.some(item => same(item, entry)));
    if (known.length) {
      const last = users.at(-1)!, newest = said.filter(entry => (entry.at ?? Infinity) <= (last.at ?? 0)).at(-1);
      // A helper that reads the same messages adds nothing. Otherwise a repeated message may be a new one.
      if (known.length === users.length && newest && same(newest, last)) continue;
      return null;
    }
    // One short exchange is a helper. A longer one, or one under the agent's own instructions, can be the talk with the user.
    if (users.length > 1 || !thread.fork && own.some(entry => entry.first && entry.role === "assistant") || thread.prompt && main.some(item => samePrompt(item.thread.prompt, thread.prompt))) return null;
    later.push(...own.map(entry => ({ ...entry, side: true as const })));
  }
  return { earlier, later };
}

/** Every text inside, because a credential in a nested field is not seen from outside. */
function textsIn(content: string): string[] {
  const found = [content], visit = (value: unknown): void => {
    if (typeof value === "string") found.push(value); else if (value && typeof value === "object") for (const item of Object.values(value)) visit(item);
  };
  try { visit(JSON.parse(content)); } catch { /* Plain text. */ }
  return found;
}

/**
 * The agent's own instructions and the messages around the graded input, from the calls of the main agent. Anything that
 * cannot be carried in full marks its part as unreadable, because a judge must never take a gap for the whole story.
 * Returns undefined when nothing was captured, so that a snapshot without them stays as it was before they were recorded.
 */
export function agentContext(generations: readonly GenerationView[], input: string | null, firstToolAt: number | null, clean: Clean): AgentContext | undefined {
  const calls = [...generations].sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity)).map(view => ({ ...readTranscript(view), at: view.startedAt }));
  // Each text on its own: joined texts are no longer JSON, and a credential inside one would then be missed.
  const safe = (content: string) => textsIn(content).every(item => !UNAVAILABLE_EVIDENCE.test(item) && !clean(item).redacted);
  let prompts = [...new Set(calls.map(call => call.prompts.join("\n\n")).filter(Boolean))];
  if (size(prompts.join("\n\n")) > MAX_SYSTEM_PROMPT_BYTES) prompts = [...new Map(prompts.map(prompt => [withoutTimes(prompt), prompt] as const).reverse()).values()].reverse();
  const promptsReadable = !calls.some(call => call.promptLost) && size(prompts.join("\n\n")) <= MAX_SYSTEM_PROMPT_BYTES && prompts.every(safe);

  const arrange = () => {
    comparisons = 0;
    try { return conversationOf(threadsOf(calls.map(call => ({ prompt: call.prompts.join("\n\n"), messages: call.messages, at: call.at }))), input, firstToolAt); }
    catch (cause) { if (cause instanceof TooManyComparisons) return null; throw cause; }
  };
  const conversation = calls.some(call => call.messagesLost) || calls.filter(call => call.messages.length).length > MAX_CALLS ? null : arrange();
  const crowded = conversation !== null && conversation.earlier.length + conversation.later.length > MAX_MESSAGES, readable = crowded ? null : conversation;
  const plain = ({ role, content, tool }: Entry): AgentMessage => ({ role, content, ...(tool ? { tool } : {}) });
  const earlier = readable?.earlier.map(plain) ?? [], later = readable?.later.map(entry => {
    const content = entry.side && (entry.content.length > MAX_SIDE_CHARACTERS || !safe(entry.content)) ? `(Not included: ${entry.content.length} characters)` : entry.content;
    return { at: entry.at, ...plain({ ...entry, content }), ...(entry.side ? { side: true as const } : {}) };
  }) ?? [];
  const all = [...earlier, ...later];
  const messagesReadable = readable !== null && later.every(entry => entry.at !== null) && size(all.map(entry => entry.content).join("\n\n")) <= MAX_CONVERSATION_BYTES && all.every(entry => safe(entry.content));
  if (promptsReadable && messagesReadable && !prompts.length && !all.length) return undefined;
  return {
    systemPrompt: !promptsReadable ? { status: "unreadable", values: [] } : prompts.length ? { status: "available", values: prompts } : { status: "missing", values: [] },
    messages: messagesReadable ? { status: "available", earlier, later: later.map(entry => ({ ...entry, at: entry.at! })).sort((a, b) => a.at - b.at) } : { status: "unreadable", earlier: [], later: [] },
  };
}

const DROPPED: AgentContext = { systemPrompt: { status: "shed", values: [] }, messages: { status: "shed", earlier: [], later: [] } };
/** Room for the mark that context was dropped, and the comma and name around it. */
export const CONTEXT_MARK_BYTES = size(JSON.stringify({ context: DROPPED }));
/** Existing evidence comes first. Context that does not fit is marked as dropped, because its absence would read as "never captured". */
export function addAgentContext(snapshot: Snapshot, context: AgentContext | undefined, limit: number): void {
  if (!context) return;
  snapshot.context = context;
  if (size(JSON.stringify(snapshot)) > limit) snapshot.context = DROPPED;
}
export function dropContext(snapshot: Snapshot): void { if (snapshot.context) snapshot.context = DROPPED; }
/** At the experiment limit, only a judge check that reads the context may keep it. */
export function shedUnreadContext(results: readonly CaseResult[], reads: (result: CaseResult) => boolean): void {
  for (const result of results) if (result.snapshot.context && !reads(result)) result.snapshot = { ...result.snapshot, context: DROPPED };
}
