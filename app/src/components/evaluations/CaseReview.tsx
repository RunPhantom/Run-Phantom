import { CopyFixBrief } from "../fix-loop/CopyFixBrief";
import { FixCheckButton } from "../fix-loop/FixCheckButton";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ArrowUpRight, Split } from "lucide-react";
import { evaluationsApi, type Experiment } from "../../api/evaluations";
import { diffStats, wordDiff, type DiffPart } from "../playground/word-diff";
import { ruleLabel } from "./RuleEditor";
import { CheckDetail, stepPath as spanPath, ToolPath } from "./CasePanel";
import { saveReviewOnEnter } from "./Experiments";
import { HumanReview } from "./HumanReview";
import { Outcome } from "./outcome";
import { CHANGE_LABEL, signed, type ChangedCase } from "./results-model";
import { useExperimentReview } from "./drafts";
import { Button } from "../ui/button";
import { Select } from "./field";
import { useRegisterShortcuts } from "../../shell/commands";
import { useNavigate } from "react-router-dom";
import { plural } from "../../utils/helpers";
import { compareToolPaths, type ToolPathReview } from "./tool-divergence";
import "./tool-divergence.css";

const WORD = { pass: "Passed", fail: "Failed", inconclusive: "Could not check" } as const;
type Result = Experiment["results"][number];

function useFrozen(id: string) {
  return useQuery({
    queryKey: ["evaluations", "experiment", id],
    queryFn: ({ signal }) => evaluationsApi.experiment(id, signal),
    // Later steps of an agent run take its result back. Every other finished result stays as it is.
    staleTime: query => query.state.data?.status === "completed" && !query.state.data.batch ? Infinity : 0,
    refetchInterval: query => query.state.data?.batch ? 5000 : false,
  });
}

const observed = {
  name: "called a different tool",
  extra: "made an extra call",
  ended: "stopped calling tools here",
  error: "recorded a new tool error",
  recovery: "no longer recorded a tool error",
  arguments: "passed different arguments",
};
const unavailable = {
  input: "Both runs need a verified match to the case input.",
  capture: "The recorded tool paths are incomplete.",
  timing: "Missing, tied or overlapping timestamps make the order uncertain.",
};

function stepPath(result: Result, index: number) {
  return spanPath(result.runId, result.snapshot.tools[index].spanId);
}

function ToolComparison({ review, left, right }: { review: ToolPathReview; left: Result; right: Result }) {
  if (review.kind === "inconclusive") return <p className="evaluation-meta">
    <strong>Tool comparison inconclusive.</strong> {unavailable[review.reason]}
  </p>;
  const gaps = [review.argumentsUnknown && "arguments", review.errorsUnknown && "error states"].filter(Boolean).join(" and ");
  const note = gaps && `Some ${gaps} are unavailable.`;
  if (review.kind === "same") return <p className="evaluation-meta">
    {!review.count ? "Neither run called a tool." : <>
      {review.count === 1 ? "Both runs called the same tool." : `Same sequence of ${review.count} tool calls.`} {note || "Arguments and error states match."}
    </>}
  </p>;
  const { index, change } = review;
  const input = review.argumentsChanged && change !== "arguments" ? `${observed.arguments} and ` : "";
  return <div className="evaluation-tool-change">
    <div className="evaluation-tool-reason">
      <Split aria-hidden="true" size={16} />
      <div>
        <strong>First observed change at step {index + 1}</strong>
        <p>The candidate {input}{observed[change]}. {note}</p>
      </div>
    </div>
    <div className="evaluation-tool-jumps">
      {([["Baseline", left], ["Candidate", right]] as const).map(([side, result]) => {
        const tool = result.snapshot.tools[index];
        return tool && <Link key={side} to={stepPath(result, index)} aria-label={`${side} step ${index + 1}, ${tool.name}`}>
          <span>{side}<ArrowUpRight aria-hidden="true" size={13} /></span>
          <code>{tool.name}</code>
        </Link>;
      })}
    </div>
  </div>;
}

/** Below this share of common words, marking every change is harder to read than the two texts. */
const REWRITTEN = .4;

function Response({ result, side, name, parts, changedStep }: {
  result: Result; side: "Baseline" | "Candidate"; name: string; parts: DiffPart[] | null; changedStep?: number;
}) {
  const { snapshot } = result, skip = side === "Baseline" ? "added" : "removed";
  return <section aria-label={side + " evidence"} className="evaluation-response">
    <header><div className="min-w-0"><span className="evaluation-meta">{side}</span><h4>{name}</h4></div><Outcome status={result.status} /></header>
    {result.inputMatch !== "match" && <p>Input {result.inputMatch}. This response cannot be graded against this case.</p>}
    {(!snapshot.output.complete || snapshot.redacted || snapshot.truncated) && <p>Some evidence was withheld or incomplete.</p>}
    <pre tabIndex={0} aria-label={`${side} response`}>{snapshot.output.value === null ? "Response unavailable" : snapshot.output.value === "" ? "(Empty response)" :
      parts ? parts.map((part, index) => part.kind === skip ? null : part.kind === "same" ? part.text :
        part.kind === "added" ? <ins key={index}>{part.text}</ins> : <del key={index}>{part.text}</del>) : snapshot.output.value}</pre>
    <div className="evaluation-meta">Tool path{!snapshot.toolsComplete && " · partial capture"}</div>
    <ToolPath result={result} changedStep={changedStep} />
    <Link to={`/runs/${encodeURIComponent(result.runId)}`}>Open {side.toLowerCase()} run ↗</Link>
  </section>;
}

function Checks({ left, right }: { left: Result | undefined; right: Result }) {
  const checks = right.checks.map((check, index) => ({ check, index, before: left?.checks[index]?.status ?? null }));
  const changed = left ? checks.filter(({ check, before }) => check.status !== before) : checks.filter(({ check }) => check.status !== "pass"), rest = checks.filter(item => !changed.includes(item));
  const still = rest.filter(({ check }) => check.status !== "pass");
  const list = (items: typeof checks) => <ol className="space-y-3">{items.map(({ check, index, before }) => <CheckDetail key={index} check={check} index={index} result={right} before={before} shared />)}</ol>;
  return <div className="evaluation-rule-deltas">
    {!!changed.length && list(changed)}
    {!!still.length && left && <><p className="evaluation-meta">{plural(still.length, "check")} did not pass on either side.</p>{list(still)}</>}
    {!changed.length && left && !still.length && <span className="evaluation-meta">No check changed.</span>}
    {rest.length > still.length && (left || !!changed.length) && <details><summary>{plural(rest.length - still.length, "check")} {left ? "passed on both sides" : "passed"}</summary>{list(rest.filter(({ check }) => check.status === "pass"))}</details>}
  </div>;
}

function Evidence({ left, right, names, plain }: { left: Result | undefined; right: Result; names: [string, string]; plain: boolean }) {
  const review = useMemo(() => left && compareToolPaths(left, right), [left, right]);
  const changedStep = review?.kind === "different" ? review.index : undefined;
  const { parts, rewritten } = useMemo(() => {
    const a = left?.snapshot.output, b = right.snapshot.output;
    if (!a?.complete || !b.complete || a.value === null || b.value === null || left?.inputMatch !== "match" || right.inputMatch !== "match") return { parts: null, rewritten: false };
    const parts = wordDiff(a.value, b.value), { added, removed } = diffStats(parts), words = (text: string) => text.match(/\S+/g)?.length ?? 0, longest = Math.max(words(a.value), words(b.value));
    // One or two words are always clear, even when both changed.
    return { parts, rewritten: longest > 4 && 1 - Math.max(added, removed) / longest < REWRITTEN };
  }, [left, right]);
  return <>
    <Checks left={left} right={right} />
    {review && left && <section aria-label="Tool path comparison"><ToolComparison review={review} left={left} right={right} /></section>}
    {rewritten && <p className="evaluation-meta">Mostly rewritten, so single changes are not marked.</p>}
    <div className="evaluation-evidence-pair" data-single={!left || undefined}>
      {left && <Response side="Baseline" name={names[0]} result={left} parts={rewritten || plain ? null : parts} changedStep={changedStep} />}
      <Response side="Candidate" name={names[1]} result={right} parts={rewritten || plain ? null : parts} changedStep={changedStep} />
    </div>
  </>;
}

/** The candidate of a case that was compared through several runs is its first failing one. */
export function CaseReview({ cases, baseline, candidate, candidatePasses, selected: selection, onSelect, onAddRun, runs }: {
  cases: ChangedCase[]; baseline: string; candidate: string; candidatePasses: readonly string[]; selected: string; onSelect: (caseId: string) => void;
  onAddRun: (() => void) | null; runs: ReadonlyMap<string, { pass: number; total: number; needed: number }>;
}) {
  const navigate = useNavigate(), list = useRef<HTMLUListElement>(null), rating = useRef<HTMLSelectElement>(null);
  const [plain, setPlain] = useState(false), [busy, setBusy] = useState(false), [pass, setPass] = useState(0);
  const selected = cases.find(item => item.caseId === selection) ?? cases[0], at = cases.indexOf(selected);
  const shownId = candidatePasses[pass] ?? candidate;
  const a = useFrozen(baseline), b = useFrozen(shownId);
  const left = a.data?.results.find(item => item.caseId === selected.caseId), right = b.data?.results.find(item => item.caseId === selected.caseId), counts = runs.get(selected.caseId);
  const reviews = useQuery({ queryKey: ["evaluations", "reviews", shownId], queryFn: () => evaluationsApi.reviews(shownId) });
  const { drafts, setDraft, settleDraft } = useExperimentReview(shownId), reviewed = new Set(reviews.data?.map(item => item.caseId));
  const { totalTokens, durationMs, costUsd, costEstimated } = selected.deltas ?? { totalTokens: null, durationMs: null, costUsd: null };
  useEffect(() => { setPass(Math.max(0, candidatePasses.indexOf(candidate))); }, [candidate, candidatePasses]);
  const position = useRef(at);
  position.current = at;
  // The list scrolls on its own, so a linked case far down would be selected but out of sight. Rows still grow when a font
  // arrives late, so this follows their size until the reader moves in the list.
  useEffect(() => {
    const box = list.current;
    if (!box) return;
    const show = () => {
      const row = box.querySelectorAll<HTMLElement>("li")[position.current];
      if (row && (row.offsetTop < box.scrollTop || row.offsetTop + row.offsetHeight > box.scrollTop + box.clientHeight)) box.scrollTop = row.offsetTop - (box.clientHeight - row.offsetHeight) / 2;
    };
    show();
    const sizes = new ResizeObserver(show), stop = () => sizes.disconnect(), moves = ["wheel", "touchmove", "pointerdown", "keydown", "focusin"];
    for (const item of [box, ...box.children]) sizes.observe(item);
    for (const name of moves) box.addEventListener(name, stop, { passive: true });
    return () => { stop(); for (const name of moves) box.removeEventListener(name, stop); };
  }, [selected.caseId, cases.length]);
  function select(index: number, focus: boolean) {
    const next = cases[index];
    if (!next) return;
    onSelect(next.caseId);
    const button = list.current?.querySelectorAll("button")[index];
    button?.scrollIntoView({ block: "nearest" });
    if (focus) button?.focus();
  }
  const rate = (value: "pass" | "fail") => { if (right) setDraft(selected.caseId, { rating: value, note: drafts.get(selected.caseId)?.note ?? "" }); rating.current?.focus({ preventScroll: true }); };
  useRegisterShortcuts([
    { id: "compare:next", keys: "j", scope: "Comparison", description: "Next case", handler: () => select(at + 1, false) },
    { id: "compare:previous", keys: "k", scope: "Comparison", description: "Previous case", handler: () => select(at - 1, false) },
    { id: "compare:unreviewed", keys: "n", scope: "Comparison", description: "Next regression without a review", handler: () => {
      const order = [...cases.slice(at + 1), ...cases.slice(0, at)], next = order.find(item => item.change === "regression" && !reviewed.has(item.caseId));
      if (next) select(cases.indexOf(next), false);
    } },
    { id: "compare:pass", keys: "p", scope: "Comparison", description: "Choose Pass in your review", when: () => !!right, handler: () => rate("pass") },
    { id: "compare:fail", keys: "f", scope: "Comparison", description: "Choose Fail in your review", when: () => !!right, handler: () => rate("fail") },
    { id: "compare:open", keys: "o", scope: "Comparison", description: "Open the candidate run", when: () => !!right, handler: () => { if (right) void navigate(`/runs/${encodeURIComponent(right.runId)}`); } },
    { id: "compare:open-baseline", keys: "shift+o", scope: "Comparison", description: "Open the baseline run", when: () => !!left, handler: () => { if (left) void navigate(`/runs/${encodeURIComponent(left.runId)}`); } },
    { id: "compare:text", keys: "d", scope: "Comparison", description: "Mark changes or show plain text", handler: () => setPlain(value => !value) },
  ], [cases, at, right, left, drafts, reviews.data]);
  return <div className="evaluation-case-review">
    <ul ref={list} aria-label="Compared cases">{cases.map((item, index) =>
      <li key={item.caseId}>
        <button type="button" aria-pressed={selected === item} onClick={() => onSelect(item.caseId)}
          onKeyDown={event => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            const direction = ["ArrowDown", "j"].includes(event.key) ? 1 : ["ArrowUp", "k"].includes(event.key) ? -1 : 0;
            if (!direction) return;
            event.preventDefault(); event.stopPropagation();
            select(index + direction, true);
          }}>
          <strong>{item.caseName}<span className="sr-only">: </span><span data-change={item.change}>{CHANGE_LABEL[item.change]}</span></strong>
          <span className="flex flex-wrap items-center gap-x-1.5"><Outcome status={item.candidate} text={item.baseline === null ? undefined : `${WORD[item.baseline]} → ${WORD[item.candidate]}`} />{reviewed.has(item.caseId) && <span className="evaluation-meta">· Reviewed</span>}</span>
          {item.also && <span className="evaluation-meta">{item.also === "new" ? "Also fails something that passed before" : "May also fail for a new reason"}</span>}
        </button>
      </li>)}</ul>
    <div key={selected.caseId} className="evaluation-review-focus rp-fade-rise" role="group" aria-label="Case evidence">
      <div className="flex flex-wrap items-baseline justify-between gap-2"><h3 className="min-w-0 [overflow-wrap:anywhere]">{selected.caseName}</h3><span data-change={selected.change}>{CHANGE_LABEL[selected.change]}</span></div>
      {counts && counts.total > 1 ? <div className="flex flex-wrap items-center gap-3"><p>{counts.pass} of {counts.total} runs passed, needs {counts.needed}.</p>
        <label className="flex items-center gap-2">Shown run <Select className="w-auto" value={pass} onChange={event => setPass(Number(event.target.value))}>{candidatePasses.map((id, index) => <option key={id} value={index}>Run {index + 1}</option>)}</Select></label></div>
        : left && <div className="evaluation-deltas">
          <span>Tokens <b>{signed(totalTokens) ?? "Not reported"}</b></span>
          <span>Time <b>{signed(durationMs, " ms") ?? "Not reported"}</b></span>
          <span>Cost <b>{signed(costUsd, " USD") ?? "Not known"}</b>{costEstimated && (costEstimated === "both" ? " at list prices" : " with list prices on one side")}</span>
        </div>}
      {selected.change === "newCase" && <p>The baseline never had this case. It must pass, and it counts as neither a regression nor an improvement. {onAddRun && <Button variant="link" size="sm" onClick={onAddRun}>Add a baseline run</Button>}</p>}
      {left && right && left.runId === right.runId && <p className="results-warning">Both sides used the same run, so this case shows no change.</p>}
      {a.isError || b.isError ? <p role="alert">Could not load this comparison. Your experiments are safe. <Button variant="link" size="sm" onClick={() => { void a.refetch(); void b.refetch(); }}>Try again</Button></p>
        : !a.data || !b.data ? <p role="status">Loading saved evidence…</p>
        : !right ? <p>The candidate has no run for this case. {b.data.partial?.missing.find(item => item.caseId === selected.caseId)?.detail}</p>
        : <><Evidence left={left} right={right} names={[a.data.name, b.data.name]} plain={plain} />
          {right.status === "fail" && b.data.status === "completed" && b.data.origin !== "promptRun" && <div className="flex flex-wrap items-start gap-2">
            <FixCheckButton runId={right.runId} runFailed={false} failedCase={{ experimentId: shownId, caseId: right.caseId }} /><CopyFixBrief experimentId={shownId} caseId={right.caseId} /></div>}
          <div onKeyDown={saveReviewOnEnter}><HumanReview cases={[right]} visible={[right]} selected={right.caseId} onSelect={() => {}} drafts={drafts} onDraft={setDraft} onSettled={settleDraft} ratingRef={rating}
            busy={busy} active={false} reviews={reviews.data?.filter(item => item.caseId === right.caseId)} error={reviews.error} onRetry={() => void reviews.refetch()}
            onSave={async (id, draft) => { setBusy(true); try { await evaluationsApi.review(shownId, id, draft.rating, draft.note); await reviews.refetch(); return id; } finally { setBusy(false); } }} />
            <p className="evaluation-meta mt-2">Your review does not change the check result or the gate.</p></div></>}
    </div>
  </div>;
}
