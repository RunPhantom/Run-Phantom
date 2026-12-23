import { useEffect, useId, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { CircleHelp, Check } from "lucide-react";
import { runReviewApi, type AiReview, type AiReviewJob, type AiReviewPlan } from "../../api/run-review";
import { Button } from "../ui/button";
import { FindingCard } from "./FindingCard";
import { costLimit, plural, spentText } from "./review-model";
import { useReviewJob } from "./use-run-review";

const message = (error: unknown) => error instanceof Error && error.message ? error.message : "Something went wrong. Nothing was sent.";

/** Asks a model about one run or several. Nothing leaves this machine until the button that names the price is pressed. */
export function AiReviewSection({ runIds, reviewed, names }: { runIds: readonly string[]; /** An answer for this run is already on the screen. */ reviewed: boolean; names?: ReadonlyMap<string, string> }) {
  const { job, lost, set } = useReviewJob(runIds);
  const plan = useMutation({ mutationFn: () => runReviewApi.plan(runIds) });
  const start = useMutation({
    mutationFn: ({ chosen, calls, usd }: { chosen: string[]; calls: number; usd: number }) =>
      runReviewApi.start({ runIds: chosen, operationKey: crypto.randomUUID(), consent: { maxCalls: calls, maxCostUsd: usd } }),
    onSuccess: next => { set(next); plan.reset(); },
  });
  const stop = useMutation({ mutationFn: (id: string) => runReviewApi.cancel(id), onSuccess: set });
  const one = runIds.length === 1, running = job?.status === "running" && !lost;
  const status = useRef<HTMLParagraphElement>(null), wasRunning = useRef(false);
  // The button that had the focus is gone once the review starts and again when it ends.
  useEffect(() => {
    if (running !== wasRunning.current && (document.activeElement === document.body || document.activeElement === null)) status.current?.focus();
    wasRunning.current = running;
  }, [running]);

  if (running) return <div className="run-review-ai-state">
    <p ref={status} tabIndex={-1} role="status" className="run-review-working"><span aria-hidden="true" className="run-review-dot" />{progress(job, one)}</p>
    <Button size="sm" variant="secondary" loading={stop.isPending} onClick={() => stop.mutate(job.id)}>Stop</Button>
    {stop.isError && <p role="alert" className="run-review-error">{message(stop.error)}</p>}
  </div>;

  if (plan.data) return <PlanForm plan={plan.data} one={one} names={names} busy={start.isPending} error={start.isError ? message(start.error) : null}
    onCancel={() => { plan.reset(); start.reset(); }} onSend={(chosen, calls, usd) => start.mutate({ chosen, calls, usd })} />;

  return <div className="run-review-ai-state">
    {job && !(one && reviewed) && <p ref={status} tabIndex={-1} role="status" className="run-review-muted">{ended(job, one)}</p>}
    {lost && <p role="alert" className="run-review-error">Run Phantom no longer knows this review. It may have restarted. Runs that were already reviewed keep their answers.</p>}
    {!reviewed && !job && <p className="run-review-muted">A model can answer what facts cannot, for example whether the agent followed its own instructions and answered the whole request.</p>}
    <Button size="sm" variant={reviewed || job ? "secondary" : "primary"} loading={plan.isPending} onClick={() => plan.mutate()}>{reviewed ? "Ask again" : job && one ? "Try again" : "See what would be sent"}</Button>
    {plan.isError && <p role="alert" className="run-review-error">{message(plan.error)}</p>}
  </div>;
}

function progress(job: AiReviewJob, one: boolean): string {
  if (one) return "The model is reading this run. This can take a minute.";
  const finished = job.runs.filter(run => run.status === "done" || run.status === "notReviewed").length;
  return `${finished} of ${plural(job.runs.length, "run")} read.`;
}
function ended(job: AiReviewJob, one: boolean): string {
  const done = job.runs.filter(run => run.status === "done").length, cost = `Cost: ${spentText(job.costUsd)}${job.unknownCostCalls ? `, with ${plural(job.unknownCostCalls, "call")} counted at the highest price` : ""}.`;
  if (one) return done ? cost : `${job.runs[0].reason ?? "The run was not reviewed."} ${cost}`;
  return `${job.status === "cancelled" ? "Stopped. " : ""}${done} of ${plural(job.runs.length, "run")} reviewed. ${cost}`;
}

function PlanForm({ plan, one, names, busy, error, onCancel, onSend }: {
  plan: AiReviewPlan; one: boolean; names?: ReadonlyMap<string, string>; busy: boolean; error: string | null; onCancel: () => void; onSend: (runIds: string[], calls: number, usd: number) => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null), again = useId(), [includeReviewed, setIncludeReviewed] = useState(one);
  useEffect(() => heading.current?.focus(), []);
  const ready = plan.runs.filter(run => run.reason === null), done = ready.filter(run => run.reviewed), chosen = includeReviewed ? ready : ready.filter(run => !run.reviewed);
  const refused = plan.runs.filter(run => run.reason !== null), blind = chosen.filter(run => !run.seesInstructions), partial = chosen.filter(run => run.seesTools !== "results");
  const limit = plan.maximumCostUsd === null ? null : costLimit(plan.maximumCostUsd), blocked = plan.unavailable ?? (limit === null ? "No price is known for this model, so a limit cannot be enforced." : chosen.length ? null : "There is nothing to send.");
  const it = one ? "this run" : "these runs";
  return <section aria-label="What would be sent" className="run-review-plan">
    <h4 ref={heading} tabIndex={-1}>What leaves this machine</h4>
    <p>The user&rsquo;s messages, the agent&rsquo;s instructions, its tool calls with their results, and the reply of {it}. They go to OpenAI, to the model <code>{plan.model}</code>. Values that look private are left out.</p>
    {blind.length > 0 && <p className="run-review-warning">{one ? "This trace does not contain the agent’s instructions. The model cannot tell whether they were followed." : `${plural(blind.length, "trace")} ${blind.length === 1 ? "does" : "do"} not contain the agent’s instructions. The model cannot tell whether they were followed.`}</p>}
    {partial.length > 0 && <p className="run-review-warning">{one ? partial[0].seesTools === "path" ? "Some tool results cannot be read in full, so all results are left out. Questions about them stay open." : "The tool calls cannot be read in full, so they are left out. Questions about them stay open."
      : `${plural(partial.length, "run")} will be sent without some tool evidence, because it cannot be read in full.`}</p>}
    {refused.length > 0 && <div className="run-review-warning"><p>{one ? "This run cannot be sent:" : `${plural(refused.length, "run")} cannot be sent:`}</p>
      <ul>{refused.map(run => <li key={run.runId}>{one ? "" : `${names?.get(run.runId) ?? run.runName}: `}{run.reason}</li>)}</ul></div>}
    {!one && done.length > 0 && <label htmlFor={again} className="run-review-choice"><input id={again} type="checkbox" className="rp-checkbox" checked={includeReviewed} onChange={event => setIncludeReviewed(event.target.checked)} />
      Also ask again about {plural(done.length, "run")} that already {done.length === 1 ? "has" : "have"} an answer</label>}
    {blocked && <p role="alert" className="run-review-error">{blocked}</p>}
    {error && <p role="alert" className="run-review-error">{error}</p>}
    <div className="run-review-actions">
      <Button size="sm" variant="primary" loading={busy} disabled={blocked !== null} onClick={() => onSend(chosen.map(run => run.runId), chosen.length, limit!.usd)}>
        {limit === null || !chosen.length ? "Send" : `Send ${one ? "" : `${plural(chosen.length, "run")} `}for at most ${limit.text}`}</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
    </div>
  </section>;
}

export function AiAnswers({ review, stale, onLeave }: { review: AiReview; stale: boolean; onLeave: () => void }) {
  return <div className="run-review-answers">
    {stale && <p className="run-review-warning">New steps arrived after the model read this run. Ask again for a current answer.</p>}
    {review.findings.length > 0 && <ul className="run-review-findings">{review.findings.map(finding => <FindingCard key={finding.id} finding={finding} runId={review.runId} onLeave={onLeave} />)}</ul>}
    {review.met.length > 0 && <ul className="run-review-areas" aria-label="Answered yes">{review.met.map(text => <li key={text} data-state="clear"><Check aria-hidden="true" /><p>{text}</p></li>)}</ul>}
    {review.unknown.length > 0 && <ul className="run-review-areas" aria-label="Could not be answered">{review.unknown.map(({ question, note }) => <li key={question} data-state="notChecked"><CircleHelp aria-hidden="true" /><p><strong>{question}: could not tell.</strong>{note && ` ${note}`}</p></li>)}</ul>}
    <p className="run-review-meta">{review.model} · {new Date(review.reviewedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}{review.usage?.costUsd != null && ` · ${spentText(review.usage.costUsd)}`}. A model can be wrong, so open the step before you act on an answer.</p>
  </div>;
}
