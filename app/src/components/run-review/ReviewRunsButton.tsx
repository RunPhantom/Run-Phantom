import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, ChevronRight, ScanSearch } from "lucide-react";
import type { UseQueryResult } from "@tanstack/react-query";
import type { RunReview } from "../../api/run-review";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { useReturnFocus } from "../ui/confirm-dialog";
import { Dialog, DialogContent } from "../ui/dialog";
import { AiReviewSection } from "./AiReviewSection";
import { outcomeOf, plural, problemsOf, uncheckedOf, type Outcome } from "./review-model";
import { REVIEW_PANEL } from "./ReviewRunButton";
import { RunReviewPanel } from "./RunReviewPanel";
import { useRunReviews } from "./use-run-review";
import "./run-review.css";

export const MAX_REVIEWED_RUNS = 50;
export interface ReviewedRun { id: string; name: string }

/** Reviews the selected runs together. `returnFocus` is used when the selection, and so this button, is gone. */
export function ReviewRunsButton({ runs, returnFocus }: { runs: readonly ReviewedRun[]; returnFocus?: () => HTMLElement | null | undefined }) {
  const [open, setOpen] = useState(false), [runId, setRunId] = useState<string | null>(null), focus = useReturnFocus(returnFocus);
  const tooMany = runs.length > MAX_REVIEWED_RUNS, one = runs.length === 1;
  return <>
    <Button type="button" size="sm" variant="secondary" aria-haspopup="dialog" disabled={!runs.length || tooMany} title={tooMany ? `Select at most ${MAX_REVIEWED_RUNS} runs to review them together` : "Look for problems in the selected runs"}
      onClick={() => { setRunId(one ? runs[0].id : null); setOpen(true); }}><ScanSearch aria-hidden="true" />Review</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent title={runId ? `Review of ${runs.find(run => run.id === runId)?.name ?? "this run"}` : `Review of ${plural(runs.length, "run")}`} description="Reads the recorded steps. Nothing leaves this machine unless you ask a model." className={REVIEW_PANEL} onOpenAutoFocus={focus.capture} onCloseAutoFocus={focus.restore}>
        {runId && !one && <Button size="sm" variant="ghost" className="run-review-back" onClick={() => setRunId(null)}><ArrowLeft aria-hidden="true" />All {runs.length} runs</Button>}
        {runId ? <RunReviewPanel key={runId} runId={runId} onLeave={() => setOpen(false)} /> : <RunList runs={runs} onOpen={setRunId} />}
      </DialogContent>
    </Dialog>
  </>;
}

const OUTCOME: Record<Outcome, { tone: "danger" | "neutral" | "accent"; text: (review: RunReview) => string }> = {
  problems: { tone: "danger", text: review => plural(problemsOf(review).length, "problem") },
  noneFound: { tone: "neutral", text: () => "None found" },
  running: { tone: "accent", text: () => "Still working" },
};
function RunList({ runs, onOpen }: { runs: readonly ReviewedRun[]; onOpen: (runId: string) => void }) {
  const ids = useMemo(() => runs.map(run => run.id), [runs]), results = useRunReviews(ids, true), [onlyProblems, setOnlyProblems] = useState(false);
  const names = useMemo(() => new Map(runs.map(run => [run.id, run.name])), [runs]);
  const read = results.flatMap(result => result.data ?? []), waiting = results.filter(result => result.isPending).length, failed = results.filter(result => result.isError).length;
  const count = (outcome: Outcome) => read.filter(review => outcomeOf(review) === outcome).length, problems = count("problems"), gaps = read.filter(review => review.finished && uncheckedOf(review).length).length;
  useEffect(() => { if (onlyProblems && !problems && !waiting) setOnlyProblems(false); }, [onlyProblems, problems, waiting]);
  const summary = [problems ? `${plural(problems, "run")} with problems` : "No problems found in any run", count("running") && `${count("running")} still working`, failed && `${failed} could not be read`].filter(Boolean).join(", ");
  return <div className="run-review">
    <div role="status" className="run-review-headline" data-outcome={waiting ? "running" : problems ? "problems" : "noneFound"}>
      <p className="run-review-title">{waiting ? `Reading ${plural(runs.length, "run")}, ${read.length + failed} done` : `${summary}.`}</p>
      {!waiting && <p>{gaps ? `${plural(gaps, "run")} could not be checked in full. ` : ""}Whether the answers are right needs a model or a person.</p>}
    </div>
    {problems > 0 && problems < runs.length && <div className="run-review-filter" role="group" aria-label="Show">
      <button type="button" aria-pressed={!onlyProblems} onClick={() => setOnlyProblems(false)}>All {runs.length}</button><button type="button" aria-pressed={onlyProblems} onClick={() => setOnlyProblems(true)}>With problems {problems}</button></div>}
    <ul className="run-review-list">{runs.map((run, index) => <RunRow key={run.id} run={run} result={results[index]} hidden={onlyProblems && !(results[index].data && outcomeOf(results[index].data) === "problems")} onOpen={() => onOpen(run.id)} />)}</ul>
    {read.some(review => review.aiAvailable) && <section aria-labelledby="run-review-ai"><h3 id="run-review-ai">Ask a model about all of them</h3><AiReviewSection runIds={ids} reviewed={false} names={names} /></section>}
  </div>;
}
function RunRow({ run, result, hidden, onOpen }: { run: ReviewedRun; result: UseQueryResult<RunReview>; hidden: boolean; onOpen: () => void }) {
  if (hidden) return null;
  const review = result.data, outcome = review && OUTCOME[outcomeOf(review)], first = review && problemsOf(review)[0];
  return <li><button type="button" onClick={onOpen}>
    <span className="run-review-row-text"><span className="run-review-row-name">{review?.request ?? run.name}</span>
      <span className="run-review-row-detail">{review?.request && `${run.name}${first || review.ai || uncheckedOf(review).length ? " · " : ""}`}{result.isError ? "This run could not be read." : first ? first.title : review?.ai ? "Also read by a model." : review && uncheckedOf(review).length ? `${plural(uncheckedOf(review).length, "area")} not checked.` : ""}</span></span>
    {outcome && review ? <Badge tone={outcome.tone}>{outcome.text(review)}</Badge> : <Badge tone={result.isError ? "warning" : "neutral"}>{result.isError ? "Unknown" : "Reading"}</Badge>}
    <ChevronRight aria-hidden="true" />
  </button></li>;
}
