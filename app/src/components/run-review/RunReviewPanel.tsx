import { Check, CircleAlert, CircleHelp } from "lucide-react";
import { ApiError } from "../../api/request";
import type { ReviewedArea, RunReview } from "../../api/run-review";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { AiAnswers, AiReviewSection } from "./AiReviewSection";
import { FindingCard } from "./FindingCard";
import { AREA_LABEL, headline, isStale, notesOf, outcomeOf, plural } from "./review-model";
import { useRunReview } from "./use-run-review";
import "./run-review.css";

const ICON = { clear: Check, problem: CircleAlert, notChecked: CircleHelp } as const;
const STATE = { clear: "Nothing found", problem: "Problem found", notChecked: "Not checked" } as const;

function Areas({ areas }: { areas: readonly ReviewedArea[] }) {
  return <ul className="run-review-areas">{areas.map(({ area, state, text }) => {
    const Icon = ICON[state];
    return <li key={area} data-state={state}><Icon aria-hidden="true" /><p><strong>{AREA_LABEL[area]}</strong> <span className="run-review-state">{STATE[state]}</span><br />{text}</p></li>;
  })}</ul>;
}

/** One run. `onLeave` is called when a link opens another page. */
export function RunReviewPanel({ runId, onLeave }: { runId: string; onLeave: () => void }) {
  const query = useRunReview(runId, true);
  if (query.isPending) return <div className="run-review" role="status" aria-label="Reading the run"><Skeleton className="h-6 w-48" /><Skeleton className="h-4 w-72 max-w-full" /><Skeleton className="h-28 w-full" /><Skeleton className="h-28 w-full" /></div>;
  if (query.isError) {
    const gone = query.error instanceof ApiError && query.error.status === 404;
    return <div className="run-review"><p role="alert" className="run-review-error">{gone ? "This run was deleted or never existed on this machine." : `This run could not be reviewed. ${query.error.message}`}</p>
      {!gone && <div className="run-review-actions"><Button size="sm" variant="secondary" loading={query.isFetching} onClick={() => void query.refetch()}>Try again</Button></div>}</div>;
  }
  return <Review review={query.data} onLeave={onLeave} onRefresh={() => void query.refetch()} refreshing={query.isFetching} />;
}

function Review({ review, onLeave, onRefresh, refreshing }: { review: RunReview; onLeave: () => void; onRefresh: () => void; refreshing: boolean }) {
  const { title, detail } = headline(review), notes = notesOf(review), problems = review.findings.filter(finding => finding.level === "problem"), outcome = outcomeOf(review);
  return <div className="run-review">
    <div role="status" className="run-review-headline" data-outcome={outcome}><p className="run-review-title">{title}</p><p>{detail}</p></div>
    {!review.finished ? <div className="run-review-actions"><Button size="sm" variant="secondary" loading={refreshing} onClick={onRefresh}>Check again</Button></div> : <>
      {problems.length > 0 && <section aria-label="Problems"><ul className="run-review-findings">{problems.map(finding => <FindingCard key={finding.id} finding={finding} runId={review.runId} onLeave={onLeave} />)}</ul></section>}
      {notes.length > 0 && <details className="run-review-notes" open={!problems.length || undefined}><summary>{plural(notes.length, "thing")} worth knowing</summary><ul className="run-review-findings">{notes.map(finding => <FindingCard key={finding.id} finding={finding} runId={review.runId} onLeave={onLeave} />)}</ul></details>}
      <section aria-labelledby="run-review-ai"><h3 id="run-review-ai">{review.ai ? "What a model says" : "Ask a model"}</h3>
        {review.ai && <AiAnswers review={review.ai} stale={isStale(review)} onLeave={onLeave} />}
        {review.aiAvailable ? <AiReviewSection runIds={[review.runId]} reviewed={review.ai !== null} /> : !review.ai && <p className="run-review-muted">Not available yet. Whether the agent followed its instructions and gave a right answer was not checked.</p>}
      </section>
      <section aria-labelledby="run-review-areas"><h3 id="run-review-areas">Checked without a model</h3><Areas areas={review.areas} /></section>
    </>}
  </div>;
}
