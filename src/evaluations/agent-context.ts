import type { NormalizedSpan } from "../spans/normalized";
import { UNAVAILABLE_EVIDENCE, type AgentContext, type CaseResult, type Snapshot } from "./protocol";

export const MAX_SYSTEM_PROMPT_BYTES = 32 * 1024;
export const MAX_CONVERSATION_BYTES = 16 * 1024;
const MAX_MESSAGES = 60;
const encoder = new TextEncoder();
const size = (text: string) => encoder.encode(text).byteLength;

export interface GenerationView { normalized: NormalizedSpan; readable: boolean; startedAt: number | null }
type Clean = (text: string) => { redacted: boolean };

const isDeveloper = (raw: unknown): boolean => !!raw && typeof raw === "object" && (raw as { role?: unknown }).role === "developer";
/** One system message can reach us both in the message list and as the joined prompt, so the joined prompt wins. */
function instructions(span: Extract<NormalizedSpan, { kind: "llm" }>): string {
  const developer = span.messages.filter(message => isDeveloper(message.raw)).map(message => message.content);
  const system = span.systemPrompt || span.messages.filter(message => message.role === "system").map(message => message.content).join("\n\n");
  return [system, ...developer].filter(text => text.trim()).join("\n\n");
}

/**
 * The agent's own instructions and the messages around the graded input, from the calls of the main agent. Returns
 * undefined when nothing was captured, so that a snapshot without them stays as it was before they were recorded.
 */
export function agentContext(generations: readonly GenerationView[], input: string | null, clean: Clean): AgentContext | undefined {
  const ordered = [...generations].sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity));
  const usable = (text: string, limit: number) => size(text) <= limit && !UNAVAILABLE_EVIDENCE.test(text) && !clean(text).redacted;
  const prompts: string[] = [], earlier: Array<{ role: "user" | "assistant" | "tool"; content: string }> = [], later: Array<{ at: number; content: string }> = [];
  let promptsReadable = true, messagesReadable = true, first = true;
  const seen = new Set<string>(input === null ? [] : [input]);
  for (const { normalized, readable, startedAt } of ordered) {
    if (!readable) { promptsReadable = false; messagesReadable = false; continue; }
    if (normalized.kind !== "llm") continue;
    const prompt = instructions(normalized);
    if (prompt && !prompts.includes(prompt)) prompts.push(prompt);
    const messages = normalized.messages.filter(message => message.role !== "system" && !isDeveloper(message.raw));
    if (!messages.length) continue;
    if (first) {
      first = false;
      const last = messages.map(message => message.role).lastIndexOf("user");
      for (const { role, content } of messages.slice(0, Math.max(last, 0))) if (role !== "system") earlier.push({ role, content });
      for (const message of messages) if (message.role === "user") seen.add(message.content);
    } else for (const { role, content } of messages) {
      if (role !== "user" || seen.has(content)) continue;
      seen.add(content);
      if (startedAt === null) messagesReadable = false; else later.push({ at: startedAt, content });
    }
  }
  if (prompts.length && !usable(prompts.join("\n\n"), MAX_SYSTEM_PROMPT_BYTES)) promptsReadable = false;
  const conversation = [...earlier, ...later];
  if (conversation.length > MAX_MESSAGES || conversation.length && !usable(conversation.map(message => message.content).join("\n"), MAX_CONVERSATION_BYTES)) messagesReadable = false;
  if (promptsReadable && messagesReadable && !prompts.length && !conversation.length) return undefined;
  return {
    systemPrompt: !promptsReadable ? { status: "unreadable", values: [] } : prompts.length ? { status: "available", values: prompts } : { status: "missing", values: [] },
    messages: messagesReadable ? { status: "available", earlier, later } : { status: "unreadable", earlier: [], later: [] },
  };
}

const DROPPED: AgentContext = { systemPrompt: { status: "shed", values: [] }, messages: { status: "shed", earlier: [], later: [] } };
/** Existing evidence comes first. Context that does not fit is marked as dropped, because its absence would read as "never captured". */
export function addAgentContext(snapshot: Snapshot, context: AgentContext | undefined, limit: number): void {
  if (!context) return;
  snapshot.context = context;
  if (size(JSON.stringify(snapshot)) <= limit) return;
  snapshot.context = DROPPED;
  if (size(JSON.stringify(snapshot)) > limit) delete snapshot.context;
}
/** At the experiment limit, only a judge check that reads the context may keep it. */
export function shedUnreadContext(results: readonly CaseResult[], reads: (result: CaseResult) => boolean): void {
  for (const result of results) if (result.snapshot.context && !reads(result)) result.snapshot = { ...result.snapshot, context: DROPPED };
}
