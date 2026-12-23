import { readTranscript, type GenerationView, type TranscriptMessage } from "./agent-transcript";
import { normalizeEvaluationInput, UNAVAILABLE_EVIDENCE, type AgentContext, type AgentMessage, type CaseResult, type Snapshot } from "./protocol";

export const MAX_SYSTEM_PROMPT_BYTES = 32 * 1024;
export const MAX_CONVERSATION_BYTES = 24 * 1024;
const MAX_MESSAGES = 80, MAX_SIDE_CHARACTERS = 2000;
const encoder = new TextEncoder();
const size = (text: string) => encoder.encode(text).byteLength;
type Clean = (text: string) => { redacted: boolean };

interface Entry extends TranscriptMessage { at: number | null; first: boolean }
/** One conversation with the model. An agent can hold several, for example a small one that only classifies the request. */
interface Thread { entries: Entry[]; lastAt: number | null }
const same = (left: TranscriptMessage, right: TranscriptMessage) => left.role === right.role && left.key === right.key;
const text = (content: string) => normalizeEvaluationInput(content).trim();

/** How many messages of `next` repeat this conversation: all of it, its first part, or its end when old messages were dropped. */
function overlap(before: readonly TranscriptMessage[], next: readonly TranscriptMessage[]): number {
  for (let start = 0; start < before.length; start++) {
    const left = before.length - start, length = Math.min(left, next.length);
    if ((start === 0 || length === left) && next.slice(0, length).every((message, index) => same(message, before[start + index]))) return length;
  }
  return 0;
}
function threadsOf(calls: ReadonlyArray<{ messages: TranscriptMessage[]; at: number | null }>): Thread[] {
  const threads: Thread[] = [];
  for (const { messages, at } of calls) {
    if (!messages.length) continue;
    let thread: Thread | undefined, repeated = 0;
    // On a tie the later conversation wins, because it is the one that was still going on.
    for (const candidate of threads) { const length = overlap(candidate.entries, messages); if (length && length >= repeated) { thread = candidate; repeated = length; } }
    if (!thread) { threads.push({ lastAt: at, entries: messages.map(message => ({ ...message, at, first: true })) }); continue; }
    // The agent wrote its text in the call before, and so before the tools that call used.
    for (const message of messages.slice(repeated)) thread.entries.push({ ...message, at: message.role === "assistant" ? thread.lastAt : at, first: false });
    thread.lastAt = at;
  }
  return threads;
}

interface Conversation { earlier: Entry[]; later: Array<Entry & { side?: true }> }
const lastWhere = (entries: readonly Entry[], test: (entry: Entry) => boolean): number => entries.map(test).lastIndexOf(true);
/** Where the graded input stands in this conversation, or -1. */
function askedAt({ entries }: Thread, input: string): number {
  const says = (entry: Entry, whole: boolean) => entry.role === "user" && !entry.tool && (whole ? text(entry.content) === input : text(entry.content).includes(input));
  const last = lastWhere(entries, entry => entry.first && entry.role === "user" && !entry.tool);
  if (last >= 0 && says(entries[last], false)) return last;
  const opening = lastWhere(entries, entry => entry.first && says(entry, true));
  return opening >= 0 ? opening : entries.findIndex(entry => says(entry, true));
}
/** Puts the messages around the graded input, or returns null when their order or their speaker would be a guess. */
function conversationOf(threads: readonly Thread[], graded: string | null): Conversation | null {
  if (!threads.length) return { earlier: [], later: [] };
  const input = graded === null ? "" : text(graded), exact = (thread: Thread, at: number) => text(thread.entries[at].content) === input;
  const placed = threads.map(thread => ({ thread, asked: askedAt(thread, input) }));
  let main = placed.filter(({ thread, asked }) => asked >= 0 && exact(thread, asked));
  if (!main.length) main = placed.filter(({ asked }) => asked >= 0);
  if (!main.length && threads.length === 1) main = [{ thread: threads[0], asked: lastWhere(threads[0].entries, entry => entry.first && entry.role === "user" && !entry.tool) }];
  if (!main.length || main.length > 1 && !main.every(({ thread, asked }) => exact(thread, asked))) return null;

  const sides = main.map(({ thread: { entries }, asked }) => ({ earlier: entries.slice(0, Math.max(asked, 0)),
    // The model can receive more than the input that was recorded for the run, such as retrieved text around it.
    // Tool calls and results of this run are steps of their own.
    later: entries.slice(asked >= 0 && text(entries[asked].content) === input ? asked + 1 : Math.max(asked, 0)).filter(entry => entry.first || !entry.tool) }));
  sides.sort((a, b) => b.earlier.length - a.earlier.length);
  const { earlier } = sides[0], later: Conversation["later"] = [...sides[0].later];
  for (const other of sides.slice(1)) {
    if (!other.earlier.every((entry, index) => same(entry, earlier[earlier.length - other.earlier.length + index]))) return null;
    let shared = 0;
    while (shared < other.later.length && shared < sides[0].later.length && same(other.later[shared], sides[0].later[shared])) shared++;
    later.push(...other.later.slice(shared));
  }

  const said = main.flatMap(({ thread }) => thread.entries.filter(entry => entry.role === "user" && !entry.tool));
  for (const thread of threads) {
    if (main.some(item => item.thread === thread)) continue;
    const own = thread.entries.filter(entry => !entry.tool), users = own.filter(entry => entry.role === "user"), known = users.filter(entry => said.some(item => same(item, entry)));
    if (known.length) {
      const last = users.at(-1)!, newest = said.filter(entry => (entry.at ?? Infinity) <= (last.at ?? 0)).at(-1);
      // A helper that reads the same messages adds nothing. Otherwise a repeated message may be a new one.
      if (known.length === users.length && newest && same(newest, last)) continue;
      return null;
    }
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
export function agentContext(generations: readonly GenerationView[], input: string | null, clean: Clean): AgentContext | undefined {
  const calls = [...generations].sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity)).map(view => ({ ...readTranscript(view), at: view.startedAt }));
  // Each text on its own: joined texts are no longer JSON, and a credential inside one would then be missed.
  const safe = (content: string) => textsIn(content).every(item => !UNAVAILABLE_EVIDENCE.test(item) && !clean(item).redacted);
  const prompts = [...new Set(calls.map(call => call.prompts.join("\n\n")).filter(Boolean))];
  const promptsReadable = !calls.some(call => call.promptLost) && size(prompts.join("\n\n")) <= MAX_SYSTEM_PROMPT_BYTES && prompts.every(safe);

  const conversation = calls.some(call => call.messagesLost) ? null : conversationOf(threadsOf(calls), input);
  const plain = ({ role, content, tool }: Entry): AgentMessage => ({ role, content, ...(tool ? { tool } : {}) });
  const earlier = conversation?.earlier.map(plain) ?? [], later = conversation?.later.map(entry => {
    const content = entry.side && (entry.content.length > MAX_SIDE_CHARACTERS || !safe(entry.content)) ? `(Not included: ${entry.content.length} characters)` : entry.content;
    return { at: entry.at, ...plain({ ...entry, content }), ...(entry.side ? { side: true as const } : {}) };
  }) ?? [];
  const all = [...earlier, ...later];
  const messagesReadable = conversation !== null && later.every(entry => entry.at !== null) && all.length <= MAX_MESSAGES && size(all.map(entry => entry.content).join("\n\n")) <= MAX_CONVERSATION_BYTES && all.every(entry => safe(entry.content));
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
/** At the experiment limit, only a judge check that reads the context may keep it. */
export function shedUnreadContext(results: readonly CaseResult[], reads: (result: CaseResult) => boolean): void {
  for (const result of results) if (result.snapshot.context && !reads(result)) result.snapshot = { ...result.snapshot, context: DROPPED };
}
