import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { Check, CircleAlert, CircleHelp, Info } from "lucide-react";
import { ApiError } from "../../api/request";
import type { ReviewedArea, RunReview } from "../../api/run-review";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { AiAnswers, AiReviewSection } from "./AiReviewSection";
import { FindingCard } from "./FindingCard";
import { AREA_LABEL, headline, notesOf, outcomeOf, plural } from "./review-model";
import { useRunReview } from "./use-run-review";
import "./run-review.css";

const ICON = { clear: Check, problem: CircleAlert, noted: Info, notChecked: CircleHelp } as const;
const STATE = { clear: "No problem found", problem: "Problem found", noted: "See the notes", notChecked: "Not checked" } as const;

function Areas({ areas }: { areas: readonly ReviewedArea[] }) {
  return <ul className="run-review-areas">{areas.map(({ area, state, text }) => {
    const Icon = ICON[state];
    return <li key={area} data-state={state}><Icon aria-hidden="true" /><p><strong>{AREA_LABEL[area]}</strong> <span className="run-review-state">{STATE[state]}</span><br />{text}{text.includes("does not list the agent’s tools") && <> <Link to="/connect?tab=opentelemetry" className="font-medium text-rp-blue underline-offset-4 hover:underline">Send the list of tools</Link></>}</p></li>;
  })}</ul>;
}

/** One run. `onLeave` is called when a link opens another page in this tab. */
export function RunReviewPanel({ runId, onLeave, newTab = false }: { runId: string; onLeave: () => void; newTab?: boolean }) {
  const query = useRunReview(runId, true);
  if (query.isPending) return <div className="run-review" role="status" aria-label="Reading the run"><Skeleton className="h-6 w-48" /><Skeleton className="h-4 w-72 max-w-full" /><Skeleton className="h-28 w-full" /><Skeleton className="h-28 w-full" /></div>;
  if (query.isError) {
    const gone = query.error instanceof ApiError && query.error.status === 404;
    return <div className="run-review"><p role="alert" className="run-review-error">{gone ? "This run was deleted or never existed on this machine." : query.error instanceof ApiError ? `This run could not be reviewed. ${query.error.message}` : "Run Phantom does not answer at the moment. It may have been stopped."}</p>
      {!gone && <div className="run-review-actions"><Button size="sm" variant="secondary" loading={query.isFetching} onClick={() => void query.refetch()}>Try again</Button></div>}</div>;
  }
  return <Review review={query.data} onLeave={onLeave} newTab={newTab} onRefresh={() => void query.refetch()} refreshing={query.isFetching} />;
}

function Review({ review, onLeave, newTab, onRefresh, refreshing }: { review: RunReview; onLeave: () => void; newTab: boolean; onRefresh: () => void; refreshing: boolean }) {
  const { title, detail } = headline(review), notes = notesOf(review), problems = review.findings.filter(finding => finding.level === "problem"), outcome = outcomeOf(review);
  const top = useRef<HTMLDivElement>(null), finished = useRef(review.finished);
  // "Check again" is gone once the run has finished.
  useEffect(() => { if (review.finished && !finished.current) top.current?.focus(); finished.current = review.finished; }, [review.finished]);
  return <div className="run-review">
    <div ref={top} tabIndex={-1} role="status" className="run-review-headline" data-outcome={outcome}><p className="run-review-title">{title}</p><p>{detail}</p></div>
    {!review.finished ? <div className="run-review-actions"><Button size="sm" variant="secondary" loading={refreshing} onClick={onRefresh}>Check again</Button></div> : <>
      {problems.length > 0 && <section aria-label="Problems"><h3 className="sr-only">Problems</h3><ul className="run-review-findings">{problems.map(finding => <FindingCard key={finding.id} finding={finding} runId={review.runId} onLeave={onLeave} newTab={newTab} />)}</ul></section>}
      {notes.length > 0 && <details className="run-review-notes" open={!problems.length || undefined}><summary><h3>{plural(notes.length, "thing")} worth knowing</h3></summary><ul className="run-review-findings">{notes.map(finding => <FindingCard key={finding.id} finding={finding} runId={review.runId} onLeave={onLeave} newTab={newTab} />)}</ul></details>}
      <section aria-labelledby="run-review-ai"><h3 id="run-review-ai">{review.ai ? "What a model says" : "Ask a model"}</h3>
        {review.ai && <AiAnswers review={review.ai} stale={review.aiStale} onLeave={onLeave} newTab={newTab} />}
        {review.aiAvailable ? <AiReviewSection runIds={[review.runId]} reviewed={review.ai !== null} active={review.aiJob} blocked={review.aiBlocked} /> : !review.ai && <p className="run-review-muted">Not available yet. Whether the agent followed its instructions and gave a right answer was not checked.</p>}
      </section>
      <section aria-labelledby="run-review-areas"><h3 id="run-review-areas">Checked without a model</h3><Areas areas={review.areas} /></section>
    </>}
  </div>;
}
