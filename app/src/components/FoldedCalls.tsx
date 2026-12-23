import { useEffect, useId, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { plural } from "../utils/helpers";
import { Chevron } from "./Icons";
import { ToolCallPill } from "./ToolCallPill";
import type { TranscriptLine, TranscriptStep } from "./conversation-steps";

type Fold = Extract<TranscriptLine, { type: "fold" }>;

/** In a live run the next call can turn single calls into a fold. Those the reader has open must stay open. */
const openOnPage = (steps: readonly TranscriptStep[]) => new Set(steps.flatMap(({ id }) =>
  document.querySelector(`[data-tool-span-id="${CSS.escape(id)}"] > button[aria-expanded="true"]`) ? [id] : []));
const spanIdAt = (element: Element | null) => element?.closest<HTMLElement>("[data-tool-span-id]")?.dataset.toolSpanId;

/** The same fold, when new items above it gave it another place on the page. */
const foldOnPage = (steps: readonly TranscriptStep[]) => [...document.querySelectorAll<HTMLElement>("[data-fold-steps]")]
  .find(({ dataset }) => { const ids = new Set(dataset.foldSteps!.split(" ")); return steps.some(({ id }) => ids.has(id)); })?.querySelector<HTMLElement>("button") ?? null;

/** Repeated calls to one tool as one line. Failed calls, retries and calls without a recorded end stay visible below it. */
export function FoldedCalls({ fold }: { fold: Fold }) {
  const [openBefore] = useState(() => openOnPage(fold.steps));
  const [focusBefore] = useState(() => { const id = spanIdAt(document.activeElement); return fold.steps.some(step => step.id === id) ? id : undefined; });
  const [before] = useState(() => { const button = foldOnPage(fold.steps); return { expanded: button?.getAttribute("aria-expanded") === "true", focused: !!button && button === document.activeElement }; });
  const [expanded, setExpanded] = useState(before.expanded);
  // What the reader opened or focused stays until they fold it, also when a running call ends well and needs no look any more.
  const [kept, setKept] = useState<ReadonlySet<string>>(() => new Set([...openBefore, ...focusBefore ? [focusBefore] : []]));
  const keep = (id: string | undefined) => { if (id) setKept(previous => previous.has(id) ? previous : new Set([...previous, id])); };
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusBefore) root.current?.querySelector<HTMLElement>(`[data-tool-span-id="${CSS.escape(focusBefore)}"] > button`)?.focus({ preventScroll: true });
    else if (before.focused) root.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [before, focusBefore]);
  const wanted = useRef<string | null>(null);
  const callsId = useId();
  const needsALook = new Set(fold.open.map(({ step }) => step.id));
  const visible = expanded ? fold.steps : fold.steps.filter(({ id }) => needsALook.has(id) || kept.has(id));
  const all = visible.length === fold.calls;
  const toggle = () => { setExpanded(!all); if (all) setKept(new Set([...kept].filter(id => needsALook.has(id)))); };

  // The timeline can point at a call that is folded away. Its pill listens for the same event, but only once it exists.
  useEffect(() => {
    const onFocusTool = (event: Event) => {
      const spanId = (event as CustomEvent<{ spanId?: string }>).detail?.spanId;
      if (expanded || !spanId || !fold.steps.some(step => step.id === spanId) || fold.open.some(({ step }) => step.id === spanId)) return;
      wanted.current = spanId;
      setExpanded(true);
    };
    document.addEventListener("runphantom:focus-tool", onFocusTool);
    return () => document.removeEventListener("runphantom:focus-tool", onFocusTool);
  }, [expanded, fold]);
  useEffect(() => {
    const spanId = wanted.current;
    if (!expanded || !spanId) return;
    wanted.current = null;
    document.dispatchEvent(new CustomEvent("runphantom:focus-tool", { detail: { spanId } }));
  }, [expanded]);

  const facts: { text: string; className?: string }[] = [
    { text: plural(fold.calls, "call") },
    ...fold.failed ? [{ text: `${fold.failed} failed`, className: "font-medium text-rp-danger" }] : [],
    ...fold.retries ? [{ text: plural(fold.retries, "retry", "retries") }] : [],
    ...fold.unclear ? [{ text: `${fold.unclear} with unknown result`, className: "text-rp-warning" }] : [],
  ];
  return (
    <div ref={root} data-folded-calls={fold.name} data-fold-steps={fold.steps.map(({ id }) => id).join(" ")} className="min-w-0 basis-full">
      <button type="button" aria-expanded={all} aria-controls={callsId} aria-label={`${fold.label}. ${all ? "Fold" : `Show all ${fold.calls} calls`}`} onClick={toggle}
        className="flex min-h-8 max-w-full flex-wrap items-center gap-x-2 rounded-sm border border-rp-line bg-rp-surface px-2.5 py-1 text-left text-xs text-rp-ink-muted transition-[background-color,border-color] duration-250 ease-standard hover:border-rp-wash-border hover:bg-rp-wash [@media(pointer:coarse)]:min-h-11">
        <Chevron open={all} size={10} />
        <span className="min-w-0 break-all font-mono font-medium text-rp-ink">{fold.name}</span>
        {facts.map(({ text, className }) => <span key={text} className={cn("flex items-center gap-2 tabular-nums", className)}><span aria-hidden="true" className="text-rp-ink-faint">·</span>{text}</span>)}
        <span className="font-medium text-rp-blue">{all ? "Fold" : `Show ${fold.calls - visible.length} more`}</span>
      </button>
      <div id={callsId} role="group" aria-label={all ? `All ${fold.calls} calls to ${fold.name}` : `Calls to ${fold.name} that need a look`} hidden={visible.length === 0} onFocus={event => keep(spanIdAt(event.target))}
        className={cn("ml-3 mt-1.5 flex-wrap items-center gap-1.5 border-l border-rp-line pl-3", visible.length ? "flex" : "hidden")}>
        {visible.map(({ item }) => item?.type === "tool" && <ToolCallPill key={item.span.id} span={item.span} initiallyOpen={openBefore.has(item.span.id)} onOpen={keep} />)}
      </div>
    </div>
  );
}
