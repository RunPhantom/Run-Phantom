import { foldCalls, type FoldStep, type StepLine } from "../../../src/evaluations/fold-calls";
import { captureCompletion } from "../../../src/spans/normalized";
import { getNormalizedTool, type Span, type SubAgent } from "../utils/types";
import { buildChatItems, subAgentsWithin, type ChatItem, type ToolGroupItem } from "./chat-items";

export interface TranscriptStep extends FoldStep {
  /** Position of the chat item that holds this step. */
  group: number;
  item: ToolGroupItem | null;
}
export type TranscriptLine = StepLine<TranscriptStep>;

/** A result that a failed check names stays open. This view does not know which checks used the run. */
const NO_CHECKED_STEPS: ReadonlySet<string> = new Set();

const toolName = (span: Span) => getNormalizedTool(span)?.name ?? span.name;

/** Tools can report a failure in their result while the span itself ends well, as MCP tools do. */
export function toolFailed(span: Span): boolean {
  const tool = getNormalizedTool(span);
  if (span.status === "ERROR" || tool?.resultIsError) return true;
  let result = tool?.result;
  if (typeof result === "string" && result.includes('"isError"')) try { result = JSON.parse(result); } catch { return false; }
  return !!result && typeof result === "object" && (result as { isError?: unknown }).isError === true;
}

/** Null when the trace does not say how the call ended. */
function callFailed(span: Span): boolean | null {
  if (toolFailed(span)) return true;
  return !span.end_time_ms || captureCompletion(span.normalized?.capture) === "unavailable" ? null : false;
}

/**
 * Lines for each tool group of one agent's transcript, by the position of its chat item. The whole transcript is read at
 * once, so a retry is recognised although the agent wrote a message after the failure.
 */
export function foldTranscript(items: readonly ChatItem[], spans: readonly Span[]): Map<number, TranscriptLine[]> {
  const parents = new Map(spans.map(span => [span.id, span.parent_span_id]));
  const shown = new Set(items.flatMap(item => item.type === "tool_group" ? item.items.flatMap(entry => entry.type === "tool" ? [entry.span.id] : []) : []));
  // Frameworks often give every loop step a span of its own. What matters here is the nearest call the reader can see.
  const shownParent = (id: string): string | null => {
    const seen = new Set([id]);
    for (let parent = parents.get(id); parent && !seen.has(parent); parent = parents.get(parent)) {
      if (shown.has(parent)) return parent;
      seen.add(parent);
    }
    return null;
  };
  const other = (id: string, group: number, item: ToolGroupItem | null): TranscriptStep =>
    ({ id, parentId: null, kind: "other", name: "", failed: false, startedAt: null, endedAt: null, group, item });
  const steps = items.flatMap((item, group): TranscriptStep[] => {
    if (item.type !== "tool_group") return [other(`item:${group}`, group, null)];
    return item.items.map(entry => entry.type === "sub_agent" ? other(entry.agent.root_span_id, group, entry) : {
      id: entry.span.id, parentId: shownParent(entry.span.id), kind: "tool", name: toolName(entry.span), failed: callFailed(entry.span),
      startedAt: entry.span.start_time_ms || null, endedAt: entry.span.end_time_ms || null, group, item: entry,
      args: entry.span.input_payload,
    });
  });
  const groups = new Map<number, TranscriptLine[]>();
  for (const line of foldCalls(steps, NO_CHECKED_STEPS)) {
    const { group, item } = line.type === "fold" ? line.steps[0]! : line.step;
    if (item) groups.set(group, [...groups.get(group) ?? [], line]);
  }
  return groups;
}

export interface FailedStep {
  id: string;
  /** Sub-agent cards that must be open to see it, the outermost first. */
  within: string[];
}

/** Every failure the transcript can show, in reading order. A streamed call has two items but is one step. */
export function failedSteps(items: readonly ChatItem[], spans: readonly Span[], subAgents: readonly SubAgent[]): FailedStep[] {
  const seen = new Set<string>();
  return failuresIn(items, spans, subAgents, []).filter(({ id }) => !seen.has(id) && seen.add(id));
}
function failuresIn(items: readonly ChatItem[], spans: readonly Span[], subAgents: readonly SubAgent[], within: string[]): FailedStep[] {
  return items.flatMap((item): FailedStep[] => {
    if (item.type === "llm_out") return item.span.status === "ERROR" ? [{ id: item.span.id, within }] : [];
    if (item.type === "capture") return item.span.status === "ERROR" ? [{ id: item.span.id, within }] : [];
    if (item.type === "llm_stop") return item.error ? [{ id: item.span.id, within }] : [];
    if (item.type !== "tool_group") return [];
    return item.items.flatMap((entry): FailedStep[] => {
      if (entry.type === "tool") return toolFailed(entry.span) ? [{ id: entry.span.id, within }] : [];
      const { agent } = entry, members = new Set(agent.span_ids), own = spans.filter(span => members.has(span.id) && span.id !== agent.root_span_id);
      const nested = subAgentsWithin(agent, subAgents);
      return [...agent.status === "ERROR" ? [{ id: agent.root_span_id, within }] : [],
        ...failuresIn(buildChatItems({ spans: own, liveEvents: [], subAgents: nested }), spans, nested, [...within, agent.root_span_id])];
    });
  });
}
