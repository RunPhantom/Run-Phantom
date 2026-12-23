import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, ScanSearch } from "lucide-react";
import type { UseQueryResult } from "@tanstack/react-query";
import type { RunReview } from "../../api/run-review";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { useReturnFocus } from "../ui/confirm-dialog";
import { Dialog, DialogContent } from "../ui/dialog";
import { AiReviewSection } from "./AiReviewSection";
import { focusPanel, keepWhileEditing } from "./panel-events";
import { openQuestions, outcomeOf, plural, problemsOf, uncheckedOf, type Outcome } from "./review-model";
import { REVIEW_PANEL } from "./ReviewRunButton";
import { RunReviewPanel } from "./RunReviewPanel";
import { useRunReviews } from "./use-run-review";
import "./run-review.css";

export const MAX_REVIEWED_RUNS = 50;
export interface ReviewedRun { id: string; name: string }

/** Reviews the selected runs together. `returnFocus` is used when the selection, and so this button, is gone. */
export function ReviewRunsButton({ runs, returnFocus }: { runs: readonly ReviewedRun[]; returnFocus?: () => HTMLElement | null | undefined }) {
  const [open, setOpen] = useState(false), [runId, setRunId] = useState<string | null>(null), [last, setLast] = useState<string | null>(null), back = useRef<HTMLButtonElement>(null), focus = useReturnFocus(returnFocus);
  // The row or the button that was pressed is gone, so the focus moves to what took its place.
  useEffect(() => { if (runId && last === runId) back.current?.focus(); }, [runId, last]);
  const limit = useId(), tooMany = runs.length > MAX_REVIEWED_RUNS, one = runs.length === 1;
  return <>
    <Button type="button" size="sm" variant="secondary" aria-haspopup="dialog" aria-describedby={tooMany ? limit : undefined} disabled={!runs.length || tooMany} title="Look for problems in the selected runs"
      onClick={() => { setLast(null); setRunId(one ? runs[0].id : null); setOpen(true); }}><ScanSearch aria-hidden="true" />Review</Button>
    {tooMany && <span id={limit} className="run-review-limit">Select at most {MAX_REVIEWED_RUNS} runs to review them together.</span>}
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent title={runId ? `Review of ${runs.find(run => run.id === runId)?.name ?? "this run"}` : `Review of ${plural(runs.length, "run")}`} description="Reads the recorded steps. Nothing leaves this machine unless you ask a model." className={REVIEW_PANEL} onEscapeKeyDown={keepWhileEditing} onOpenAutoFocus={event => { focus.capture(); focusPanel(event); }} onCloseAutoFocus={focus.restore}>
        {runId && !one && <Button ref={back} size="sm" variant="ghost" className="run-review-back" onClick={() => setRunId(null)}><ArrowLeft aria-hidden="true" />All {runs.length} runs</Button>}
        {runId ? <RunReviewPanel key={runId} runId={runId} onLeave={() => setOpen(false)} newTab={!one} /> : <RunList runs={runs} focused={last} onOpen={id => { setLast(id); setRunId(id); }} />}
      </DialogContent>
    </Dialog>
  </>;
}

const OUTCOME: Record<Outcome, { tone: "danger" | "neutral" | "accent"; text: (review: RunReview) => string }> = {
  problems: { tone: "danger", text: review => `${plural(problemsOf(review).length, "problem")}${review.findings.some(finding => finding.level === "problem") ? "" : ", says a model"}` },
  noneFound: { tone: "neutral", text: () => "None found" },
  running: { tone: "accent", text: () => "Still working" },
};
function RunList({ runs, focused, onOpen }: { runs: readonly ReviewedRun[]; /** The run that was open before. */ focused: string | null; onOpen: (runId: string) => void }) {
  const ids = useMemo(() => runs.map(run => run.id), [runs]), results = useRunReviews(ids, true), [onlyProblems, setOnlyProblems] = useState(false);
  const names = useMemo(() => new Map(runs.map(run => [run.id, run.name])), [runs]);
  const read = results.flatMap(result => result.data ?? []), waiting = results.filter(result => result.isPending).length, failed = results.filter(result => result.isError).length;
  const count = (outcome: Outcome) => read.filter(review => outcomeOf(review) === outcome).length, problems = count("problems"), none = count("noneFound"), gaps = read.filter(review => review.finished && (uncheckedOf(review).length || openQuestions(review) || review.aiStale)).length;
  useEffect(() => { if (onlyProblems && !problems && !waiting) setOnlyProblems(false); }, [onlyProblems, problems, waiting]);
  const summary = [problems > 0 && `${plural(problems, "run")} with problems`, none > 0 && (none === runs.length ? "No problems found in any run" : `${problems ? "none found" : "No problems found"} in ${plural(none, "run")}`), count("running") && `${count("running")} still working`, failed && `${failed} could not be read`].filter(Boolean).join(", ");
  return <div className="run-review">
    <div role="status" className="run-review-headline" data-outcome={waiting ? "running" : problems ? "problems" : none ? "noneFound" : "running"}>
      <p className="run-review-title">{waiting ? `Reading ${plural(runs.length, "run")}, ${read.length + failed} done` : `${summary}.`}</p>
      {!waiting && <p>{gaps ? `${plural(gaps, "run")} could not be checked in full. ` : ""}{none + problems > 0 && "Whether the answers are right needs a model or a person."}</p>}
    </div>
    {!waiting && failed > 0 && <div className="run-review-actions"><Button size="sm" variant="secondary" onClick={() => { for (const result of results) if (result.isError) void result.refetch(); }}>Try again</Button></div>}
    {problems > 0 && problems < runs.length && <div className="run-review-filter" role="group" aria-label="Show">
      <button type="button" aria-pressed={!onlyProblems} onClick={() => setOnlyProblems(false)}>All {runs.length}</button><button type="button" aria-pressed={onlyProblems} onClick={() => setOnlyProblems(true)}>With problems {problems}</button></div>}
    <ul className="run-review-list">{runs.map((run, index) => <RunRow key={run.id} run={run} result={results[index]} hidden={onlyProblems && !(results[index].data && outcomeOf(results[index].data) === "problems")} focus={focused === run.id} onOpen={() => onOpen(run.id)} />)}</ul>
    {read.some(review => review.aiAvailable) && <section aria-labelledby="run-review-ai"><h3 id="run-review-ai">Ask a model about all of them</h3><AiReviewSection runIds={ids} reviewed={false} active={read.find(review => review.aiJob)?.aiJob ?? null} blocked={read.find(review => review.aiAvailable)?.aiBlocked ?? null} names={names} /></section>}
  </div>;
}
/** What a row says below the request of the user. */
function rowText(review: RunReview): string {
  const [first] = problemsOf(review), gaps = uncheckedOf(review).length, open = openQuestions(review);
  if (review.aiJob) return "A model is reading it.";
  if (first) return first.title;
  return [gaps && `${plural(gaps, "area")} not checked`, review.ai && (review.aiStale ? "the model read an earlier state of this run" : open ? `the model could not answer ${plural(open, "question")}` : "also read by a model")].filter(Boolean).join(", ");
}
function RunRow({ run, result, hidden, focus, onOpen }: { run: ReviewedRun; result: UseQueryResult<RunReview>; hidden: boolean; focus: boolean; onOpen: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (focus) button.current?.focus(); }, [focus]);
  if (hidden) return null;
  const review = result.data, outcome = review && OUTCOME[outcomeOf(review)], text = result.isError ? "This run could not be read." : review ? rowText(review) : "";
  return <li><button ref={button} type="button" onClick={onOpen}>
    <span className="run-review-row-text"><span className="run-review-row-name">{review?.request ?? run.name}</span>
      <span className="run-review-row-detail">{[review?.request && run.name, text].filter(Boolean).join(" · ")}</span></span>
    {outcome && review ? <Badge tone={outcome.tone}>{outcome.text(review)}</Badge> : <Badge tone={result.isError ? "warning" : "neutral"}>{result.isError ? "Unknown" : "Reading"}</Badge>}
    <ChevronRight aria-hidden="true" />
  </button></li>;
}
