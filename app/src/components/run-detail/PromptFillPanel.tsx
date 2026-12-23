import { useEffect, useId, useMemo, useRef, useState } from "react";
import { promptFill, type ModelCall, type PromptBlock, type PromptFill, type PromptSizes } from "../../../../src/evaluations/prompt-fill";
import { apiJsonOrNull } from "../../api/request";
import { plural } from "../../utils/helpers";
import type { Span } from "../../utils/types";
import { ChartFrame, StackedBars, compact, type StackSeries } from "../charts";
import { Chevron } from "../Icons";
import { isShortened, modelRequests, promptCalls, promptSources } from "./prompt-calls";

const KINDS: readonly (keyof PromptSizes)[] = ["instructions", "conversation", "toolResults", "newText"];
const SERIES: readonly StackSeries[] = [
  { id: "instructions", label: "Instructions", color: "var(--rp-chart-kind-agent)" },
  { id: "conversation", label: "Conversation", color: "var(--rp-chart-kind-search)" },
  { id: "toolResults", label: "Tool results", color: "var(--rp-chart-kind-tool)" },
  { id: "newText", label: "New text", color: "var(--rp-chart-kind-model)" },
];
/** From this many calls on, the bars get a fixed width and the chart scrolls sideways. */
const SCROLL_FROM = 60, SLOT_PX = 12, AXIS_PX = 60, PLOT_PX = 150;
/** Room for the scrollbar. */
const SCROLL_BOX_PX = 170;
const SHOWN_BLOCKS = 5, PREVIEW_CHARS = 300;

const total = (sizes: PromptSizes) => KINDS.reduce((sum, kind) => sum + sizes[kind], 0);
const tokens = (count: number) => `about ${count.toLocaleString("en-US")} ${count === 1 ? "token" : "tokens"}`;

/** What each model call was sent, and which text was sent again and again. Prompts are read only once this is open. */
export function PromptFillPanel({ spans, onOpenStep }: { spans: readonly Span[]; onOpenStep?: (spanId: string) => void }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const requests = useMemo(() => modelRequests(spans), [spans]);
  // A capture can hold replies without any record of a request to the model.
  if (!requests.length) return null;
  return (
    <section aria-label="What filled the prompt" className="mx-3 rounded-md border border-rp-line bg-rp-surface sm:mx-4" data-prompt-fill>
      <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}
        className="flex min-h-9 w-full items-center gap-2 rounded-md px-3 text-left text-13 transition-colors duration-fast hover:bg-rp-row-hover sm:px-4 [@media(pointer:coarse)]:min-h-11">
        <Chevron open={open} size={10} />
        <span className="font-medium text-rp-ink">What filled the prompt</span>
        <span className="hidden truncate text-12 text-rp-ink-subtle sm:inline">Text sent to the model in each call</span>
      </button>
      <div id={bodyId} hidden={!open}>{open && <PromptFillBody spans={spans} onOpenStep={onOpenStep} />}</div>
    </section>
  );
}

const FETCHES = 6;
type Whole = ReadonlyMap<string, { shortened: string | null; attributes: string | null }>;

/**
 * The run detail shortens long attributes, and a prompt can be in one. Those spans are read whole, once. Null while that is under way.
 * A span that cannot be read stays shortened, and its call then says that its sizes are too small.
 */
function useWholeSpans(spans: readonly Span[]): readonly Span[] | null {
  const [whole, setWhole] = useState<Whole>(() => new Map());
  const missing = useMemo(() => promptSources(spans).map(({ source }) => source).filter(span => isShortened(span) && whole.get(span.id)?.shortened !== span.attributes), [spans, whole]);
  // A live run brings new spans all the time. What is being read goes on, and each prompt is kept as soon as it is there.
  const reader = useRef({ asked: new Map<string, string | null>(), queue: [] as Span[], reading: 0, closed: false });
  useEffect(() => { const own = reader.current; own.closed = false; return () => { own.closed = true; own.queue = []; own.asked.clear(); }; }, []);
  useEffect(() => {
    const own = reader.current;
    for (const span of missing) if (own.asked.get(span.id) !== span.attributes) { own.asked.set(span.id, span.attributes); own.queue.push(span); }
    const read = async () => {
      own.reading++;
      for (let span = own.queue.shift(); span && !own.closed; span = own.queue.shift()) {
        const { id, run_id, attributes: shortened } = span;
        const row = await apiJsonOrNull<{ attributes?: unknown }>(`/api/spans/${encodeURIComponent(id)}?run_id=${encodeURIComponent(run_id)}`, { cache: "no-store" }).catch(() => null);
        if (!own.closed) setWhole(previous => new Map(previous).set(id, { shortened, attributes: typeof row?.attributes === "string" ? row.attributes : shortened }));
      }
      own.reading--;
    };
    for (let more = Math.min(FETCHES - own.reading, own.queue.length); more > 0; more--) void read();
  }, [missing]);
  return useMemo(() => missing.length ? null : spans.map(span => { const read = whole.get(span.id); return read ? { ...span, attributes: read.attributes } : span; }), [missing, spans, whole]);
}

function PromptFillBody({ spans, onOpenStep }: { spans: readonly Span[]; onOpenStep?: (spanId: string) => void }) {
  const current = useWholeSpans(spans);
  const [last, setLast] = useState(current);
  if (current && current !== last) setLast(current);
  // While a live run brings more, the last complete view stays.
  const whole = current ?? last;
  return whole ? <PromptFillChart spans={whole} onOpenStep={onOpenStep} />
    : <p role="status" className="border-t border-rp-line-muted px-4 py-3 text-13 text-rp-ink-muted">Reading the prompts…</p>;
}

function PromptFillChart({ spans, onOpenStep }: { spans: readonly Span[]; onOpenStep?: (spanId: string) => void }) {
  const calls = useMemo(() => promptCalls(spans), [spans]);
  const fill = useMemo(() => promptFill(calls), [calls]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const at = fill.calls.findIndex(call => call.spanId === selectedId), selected = at < 0 ? null : at;
  const root = useRef<HTMLDivElement>(null);
  const setSelected = (index: number | null) => {
    setSelectedId(index === null ? null : fill.calls[index]?.spanId ?? null);
    // "All calls" removes the button that was pressed. As a table there is no chart, only the button that brings it back.
    if (index === null) (root.current?.querySelector<HTMLElement>("[data-stacked-bars]") ?? root.current?.querySelector<HTMLElement>("button"))?.focus({ preventScroll: true });
  };
  const missing = fill.calls.filter(call => !call.sizes).length;
  if (missing === fill.calls.length) {
    return <p className="border-t border-rp-line-muted px-4 py-3 text-13 leading-5 text-rp-ink-muted">
      {fill.calls.length === 1 ? "The prompt of the model call was" : `The prompts of all ${fill.calls.length} model calls were`} not captured, so there is nothing to measure. Many tracing libraries record prompts only when you turn on message content.
    </p>;
  }
  const cutBlocks = new Set(fill.blocks.filter(block => block.cut).map(block => block.id));
  const isPartial = fill.calls.map((call, index) => !!call.sizes && (!calls[index]!.messagesComplete || call.blocks.some(({ id }) => cutBlocks.has(id)))), partial = isPartial.filter(Boolean).length;
  const gaps = [...missing ? [`${missing === 1 ? "1 prompt was" : `${missing} prompts were`} not captured.`] : [], ...partial ? [partial === 1 ? "1 prompt was only partly captured, so its size is too small." : `${partial} prompts were only partly captured, so their sizes are too small.`] : []].join(" ");
  const largest = fill.calls.reduce((best, call, index) => (call.sizes ? total(call.sizes) : -1) > (fill.calls[best]!.sizes ? total(fill.calls[best]!.sizes!) : -1) ? index : best, 0);
  const summary = `Estimated tokens in each of ${plural(calls.length, "model call")}. The largest is call ${largest + 1} with ${tokens(total(fill.calls[largest]!.sizes!))}.${gaps && ` ${gaps}`}`;
  const width = calls.length >= SCROLL_FROM ? calls.length * SLOT_PX + AXIS_PX : undefined;
  return (
    <div ref={root} className="space-y-4 border-t border-rp-line-muted px-3 py-3 sm:px-4">
      <ChartFrame
        interactive
        summary={summary}
        title={<p className="text-12 text-rp-ink-muted">Estimated tokens per call</p>}
        legend={SERIES.map(({ label, color }) => ({ label, color }))}
        table={{
          caption: "Estimated tokens per model call", columns: ["Call", ...SERIES.map(series => series.label), "Total", "Reported input", "Cached"],
          rows: fill.calls.map((call, index) => [
            `Call ${index + 1}`, ...KINDS.map(kind => call.sizes ? call.sizes[kind].toLocaleString("en-US") : "Not captured"), call.sizes ? `${total(call.sizes).toLocaleString("en-US")}${isPartial[index] ? " or more" : ""}` : "Not captured",
            call.reportedInputTokens?.toLocaleString("en-US") ?? "Unknown", call.cachedTokens?.toLocaleString("en-US") ?? "Unknown",
          ]),
        }}
      >
        <div className={width ? "sb overflow-x-auto overflow-y-hidden" : undefined} style={{ height: width ? SCROLL_BOX_PX : PLOT_PX }}>
          <StackedBars
            label={summary}
            height={PLOT_PX}
            width={width}
            series={SERIES}
            buckets={fill.calls.map((call, index) => ({
              key: call.spanId, title: `Model call ${index + 1}`, values: KINDS.map(kind => call.sizes?.[kind] ?? 0), unknown: !call.sizes,
              notes: call.sizes ? [`${tokens(total(call.sizes))} in total (estimate)`, ...isPartial[index] ? ["Part of this prompt is missing, so the sizes are too small."] : [], ...call.cachedLabel ? [call.cachedLabel] : []] : ["The prompt of this call was not captured."],
            }))}
            axisLabels={index => `call ${index + 1}`}
            onActivate={index => setSelected(index)}
            activateHint="Click to see what this call held"
            activates="see what it held"
            emptyLabel="No text to measure"
          />
        </div>
      </ChartFrame>
      {selected === null
        ? <MostResent fill={fill} calls={calls} onOpenStep={onOpenStep} />
        : <OneCall index={selected} fill={fill} calls={calls} onOpenStep={onOpenStep} onSelect={setSelected} />}
      <p className="text-12 leading-5 text-rp-ink-subtle">{fill.note}{gaps && <span className="text-rp-warning"> {gaps}</span>}</p>
    </div>
  );
}

function MostResent({ fill, calls, onOpenStep }: { fill: PromptFill; calls: readonly ModelCall[]; onOpenStep?: (spanId: string) => void }) {
  const resent = fill.blocks.filter(block => (block.timesResent ?? 0) > 0).slice(0, SHOWN_BLOCKS);
  return (
    <div>
      <h3 className="font-sans text-13 font-medium text-rp-ink">Sent again most</h3>
      {resent.length ? <BlockList blocks={resent} calls={calls} onOpenStep={onOpenStep} />
        : <p className="mt-1 text-13 text-rp-ink-muted">No text is known to have been sent more than once.</p>}
    </div>
  );
}

function OneCall({ index, fill, calls, onOpenStep, onSelect }: {
  index: number; fill: PromptFill; calls: readonly ModelCall[]; onOpenStep?: (spanId: string) => void; onSelect: (index: number | null) => void;
}) {
  const call = fill.calls[index]!, first = index === 0, last = index === fill.calls.length - 1;
  const [allOf, setAllOf] = useState<string | null>(null), all = allOf === call.spanId;
  const byId = new Map(fill.blocks.map(block => [block.id, block]));
  const blocks = [...new Set(call.blocks.map(({ id }) => id))].map(id => byId.get(id)!).sort((a, b) => b.estimatedTokens - a.estimatedTokens);
  const as = new Map(call.blocks.map(block => [block.id, block.as]));
  const button = "rounded-control px-1 text-12 font-medium text-rp-blue underline-offset-4 hover:underline aria-disabled:cursor-default aria-disabled:text-rp-ink-faint aria-disabled:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--rp-focus)] [@media(pointer:coarse)]:min-h-11";
  return (
    <div>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 aria-live="polite" className="font-sans text-13 font-medium tabular-nums text-rp-ink">Model call {index + 1} of {fill.calls.length}</h3>
        <span className="text-12 text-rp-ink-muted">{[call.sizes && `${tokens(total(call.sizes))} (estimate)`, call.reportedInputTokens !== null && `${call.reportedInputTokens.toLocaleString("en-US")} input tokens, reported by the provider`, call.cachedLabel].filter(Boolean).join(" · ")}</span>
        <span className="ml-auto flex gap-1">
          <button type="button" className={button} aria-disabled={first} onClick={() => { if (!first) onSelect(index - 1); }}>Previous</button>
          <button type="button" className={button} aria-disabled={last} onClick={() => { if (!last) onSelect(index + 1); }}>Next</button>
          {onOpenStep && <button type="button" className={button} onClick={() => onOpenStep(call.spanId)}>Open step</button>}
          <button type="button" className={button} onClick={() => onSelect(null)}>All calls</button>
        </span>
      </div>
      {call.notes.map(note => <p key={note} className="mt-1 text-12 leading-5 text-rp-warning">{note}</p>)}
      <BlockList blocks={all ? blocks : blocks.slice(0, SHOWN_BLOCKS)} as={as} calls={calls} onOpenStep={onOpenStep} />
      {blocks.length > SHOWN_BLOCKS && <button type="button" aria-expanded={all} className={button} onClick={() => setAllOf(all ? null : call.spanId)}>{all ? "Show the largest only" : `Show all ${blocks.length} parts`}</button>}
    </div>
  );
}

const colorOf = (kind: keyof PromptSizes) => SERIES[KINDS.indexOf(kind)]!;

function BlockList({ blocks, as, calls, onOpenStep }: { blocks: readonly PromptBlock[]; as?: ReadonlyMap<string, keyof PromptSizes>; calls: readonly ModelCall[]; onOpenStep?: (spanId: string) => void }) {
  return (
    <ul className="mt-1 divide-y divide-rp-line-muted">
      {blocks.map(block => {
        const series = colorOf(as?.get(block.id) ?? block.kind);
        const text = block.firstMessage === null ? null : calls[block.firstCall - 1]?.messages?.[block.firstMessage]?.content;
        return (
          <li key={block.id} className="flex gap-2.5 py-2 text-13 leading-5" data-prompt-block={block.kind}>
            <span aria-hidden="true" className="mt-1.5 size-2 shrink-0 rounded-[2px]" style={{ background: series.color }} />
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="min-w-0 break-words font-medium text-rp-ink">{block.label}<span className="sr-only">, {series.label.toLowerCase()}</span></span>
                <span className="shrink-0 font-mono text-12 tabular-nums text-rp-ink-muted" title={block.size}>~{compact(block.estimatedTokens)} tokens</span>
              </p>
              {text && <p className="truncate text-12 text-rp-ink-subtle">{text.slice(0, PREVIEW_CHARS).replace(/\s+/g, " ")}</p>}
              <p className="text-12 text-rp-ink-muted">{block.sentence}{onOpenStep && <>{" "}<button type="button" className="font-medium text-rp-blue underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--rp-focus)]" aria-label={`Open model call ${block.firstCall}, where ${block.label} was first seen`} onClick={() => onOpenStep(block.firstSpanId)}>Open it</button></>}</p>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
