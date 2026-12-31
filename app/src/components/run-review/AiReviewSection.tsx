import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CircleHelp, Check } from "lucide-react";
import { Link } from "react-router-dom";
import { ApiError } from "../../api/request";
import { runReviewApi, type AiReview, type AiReviewJob, type AiReviewPlan, type AiReviewRequest } from "../../api/run-review";
import { Button } from "../ui/button";
import { FindingCard } from "./FindingCard";
import { costLimit, plural, spentText } from "./review-model";
import { refreshReviews, useReviewJob } from "./use-run-review";

const message = (error: unknown) => error instanceof ApiError ? error.message : "Run Phantom does not answer at the moment. Nothing was sent.";
/** Without an answer from the daemon nobody knows whether it began. The same request again is safe, because it carries the same key. */
const startError = (error: unknown) => error instanceof ApiError ? message(error) : "The connection was lost, so it is not known whether the review started. You can press Send again. The same review never starts twice.";

export interface AskedRuns {
  runIds: readonly string[];
  /** An answer for this run is already on the screen. */
  reviewed: boolean;
  /** A review that is reading one of these runs now. */
  active: string | null;
  /** What is missing before a model can be asked. */
  blocked: string | null;
  names?: ReadonlyMap<string, string>;
}
/** The model is asked a second time when it reports a problem. */
const CALLS_PER_RUN = 2;
/** Asks a model about one run or several. Nothing leaves this machine until the button that names the price is pressed. */
export function AiReviewSection({ runIds, reviewed, active, blocked, names }: AskedRuns) {
  const client = useQueryClient(), { job, lost, offline, set } = useReviewJob(runIds, active);
  // Another window may have asked in the meantime, so the answers on the screen are read again as well.
  const refresh = () => refreshReviews(client, runIds);
  const plan = useMutation({ mutationFn: () => runReviewApi.plan(runIds), onSuccess: refresh }), keys = useRef(new Map<string, string>());
  const start = useMutation({
    mutationFn: ({ runs, usd }: { runs: AiReviewRequest["runs"]; usd: number }) => {
      const choice = JSON.stringify(runs), operationKey = keys.current.get(choice) ?? crypto.randomUUID();
      keys.current.set(choice, operationKey);
      return runReviewApi.start({ runs, operationKey, consent: { maxCalls: CALLS_PER_RUN * runs.length, maxCostUsd: usd } });
    },
    onSuccess: next => { keys.current.clear(); set(next); plan.reset(); refresh(); }, onError: refresh,
  });
  const stop = useMutation({ mutationFn: (id: string) => runReviewApi.cancel(id), onSuccess: next => { set(next); refresh(); } });
  const one = runIds.length === 1, running = job?.status === "running" && !lost;
  const status = useRef<HTMLParagraphElement>(null), ask = useRef<HTMLButtonElement>(null), wasRunning = useRef(false), cancelled = useRef(false);
  // A start whose answer was lost is found again through the run itself.
  const { reset: dropPlan } = plan, { reset: dropStart } = start;
  useEffect(() => { if (running) { dropPlan(); dropStart(); } }, [running, dropPlan, dropStart]);
  // The button that had the focus is gone once the review starts, when it ends, and when the plan is put away.
  useEffect(() => {
    const nowhere = !document.activeElement || document.activeElement === document.body || document.activeElement.getAttribute("role") === "dialog";
    if (running !== wasRunning.current && nowhere) status.current?.focus();
    wasRunning.current = running;
  }, [running]);
  useEffect(() => { if (!plan.data && cancelled.current) { cancelled.current = false; ask.current?.focus(); } }, [plan.data]);

  if (running) return <div className="run-review-ai-state">
    <p ref={status} tabIndex={-1} role="status" className="run-review-working"><span aria-hidden="true" className="run-review-dot" />{progress(job, runIds)}</p>
    {offline && <p role="alert" className="run-review-error">Run Phantom does not answer at the moment. The review may still be running. This page keeps asking.</p>}
    <Button size="sm" variant="secondary" loading={stop.isPending} onClick={() => stop.mutate(job.id)}>Stop</Button>
    {stop.isError && <p role="alert" className="run-review-error">{message(stop.error)}</p>}
  </div>;

  if (plan.data) return <PlanForm plan={plan.data} one={one} names={names} busy={start.isPending} error={start.isError ? startError(start.error) : null}
    onCancel={() => { cancelled.current = true; keys.current.clear(); plan.reset(); start.reset(); }} onSend={(runs, usd) => start.mutate({ runs, usd })} />;

  return <div className="run-review-ai-state">
    {lost ? <p ref={status} tabIndex={-1} role="alert" className="run-review-error">Run Phantom no longer knows this review. It may have restarted. Runs that were already reviewed keep their answers. OpenAI may have charged for a run that was being read.</p>
      : job && <p ref={status} tabIndex={-1} role="status" className="run-review-muted">{ended(job, one, reviewed)}</p>}
    {!lost && job && !one && <NotReviewed job={job} names={names} />}
    {!reviewed && !job && <p className="run-review-muted">A model can answer what facts cannot, for example whether the agent followed its own instructions and answered the whole request.</p>}
    {blocked ? <p className="run-review-warning">{blocked} <Link to="/settings">Open Settings</Link></p>
      : <Button ref={ask} size="sm" variant={reviewed || job ? "secondary" : "primary"} loading={plan.isPending} onClick={() => plan.mutate()}>{reviewed ? "Ask again" : job && one ? "Try again" : "See what would be sent"}</Button>}
    {plan.isError && <p role="alert" className="run-review-error">{message(plan.error)}</p>}
  </div>;
}

function progress(job: AiReviewJob, shown: readonly string[]): string {
  if (job.runs.length === 1) return "The model is reading this run. This can take a minute.";
  const finished = job.runs.filter(run => run.status === "done" || run.status === "notReviewed").length;
  const others = shown.length !== job.runs.length || job.runs.some(run => !shown.includes(run.runId));
  return `${finished} of ${plural(job.runs.length, "run")} read.${others ? " They were sent together, so Stop ends the review of all of them." : ""}`;
}
function ended(job: AiReviewJob, one: boolean, reviewed: boolean): string {
  const done = job.runs.filter(run => run.status === "done").length, cost = `Cost: ${spentText(job.costUsd)}${job.unknownCostCalls ? `, with ${plural(job.unknownCostCalls, "call")} counted at the highest price` : ""}.`;
  // The answer above names its own cost, when it is known.
  if (one && done === 1 && job.runs.length === 1) return reviewed && !job.unknownCostCalls ? "The model has answered." : `The model has answered. ${cost}`;
  if (one && job.runs.length === 1) return `${job.runs[0].reason ?? "The run was not reviewed."} ${cost}`;
  return `${job.status === "cancelled" ? "Stopped. " : ""}${done} of ${plural(job.runs.length, "run")} reviewed. ${cost}`;
}

/** Money may have been spent on these as well, so each one is named with the reason. */
function NotReviewed({ job, names }: { job: AiReviewJob; names?: ReadonlyMap<string, string> }) {
  const reasons = new Map<string, string[]>();
  for (const run of job.runs) if (run.status === "notReviewed") { const reason = run.reason ?? "It was not reviewed."; reasons.set(reason, [...reasons.get(reason) ?? [], names?.get(run.runId) ?? run.runId.slice(0, 12)]); }
  return !reasons.size ? null : <ul className="run-review-warning" aria-label="Not reviewed">{[...reasons].map(([reason, runs]) => <li key={reason}><strong>{plural(runs.length, "run")}:</strong> {reason}{runs.length < job.runs.length && ` (${runs.slice(0, 5).join("; ")}${runs.length > 5 ? " and more" : ""})`}</li>)}</ul>;
}

function PlanForm({ plan, one, names, busy, error, onCancel, onSend }: {
  plan: AiReviewPlan; one: boolean; names?: ReadonlyMap<string, string>; busy: boolean; error: string | null; onCancel: () => void; onSend: (runs: AiReviewRequest["runs"], usd: number) => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null), again = useId(), [includeReviewed, setIncludeReviewed] = useState(one);
  const failure = useRef<HTMLParagraphElement>(null);
  useEffect(() => heading.current?.focus(), []);
  useEffect(() => { if (error && !busy) failure.current?.focus(); }, [error, busy]);
  const ready = plan.runs.filter(run => run.reason === null && run.fingerprint !== null), done = ready.filter(run => run.reviewed), chosen = includeReviewed ? ready : ready.filter(run => !run.reviewed);
  const refused = plan.runs.filter(run => run.reason !== null), blind = chosen.filter(run => !run.seesInstructions), partial = chosen.filter(run => run.seesTools !== "results");
  const ceilings = chosen.map(run => run.ceilingUsd), limit = ceilings.includes(null) ? null : costLimit(ceilings.reduce<number>((sum, usd) => sum + usd!, 0));
  const blocked = plan.unavailable ?? (!chosen.length ? "There is nothing to send." : limit === null ? "No price is known for this model, so a limit cannot be enforced." : null);
  const any = (test: (run: AiReviewPlan["runs"][number]) => boolean) => chosen.some(test);
  const parts = ["the user’s messages", any(run => run.seesInstructions) && "the agent’s instructions", "the names and descriptions of the agent’s tools", any(run => run.seesTools === "results") ? "the tool calls with their results" : any(run => run.seesTools === "path") && "the tool calls without their results", "the reply"].filter((part): part is string => !!part);
  const list = `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  return <section aria-label="What would be sent" className="run-review-plan">
    <h4 ref={heading} tabIndex={-1}>What leaves this machine</h4>
    {chosen.length > 0 && <>
      <p>{list[0].toUpperCase() + list.slice(1)} of {one ? "this run" : plural(chosen.length, "run")}. They go to OpenAI, to the model <code>{plan.model}</code>.</p>
      <p>Names, addresses and other personal details in {one ? "it" : "them"} are sent too. Only keys and passwords that Run Phantom recognises are hidden.</p></>}
    {chosen.length > 0 && <p>If the model reports a problem, the same text is sent once more. Only what it reports both times is shown as a problem. The price below covers both.</p>}
    {plan.preview !== null && <details className="run-review-preview"><summary>Read everything that is sent</summary><pre tabIndex={0} aria-label="Everything that is sent">{plan.preview}</pre></details>}
    {!one && chosen.length > 0 && <p className="run-review-muted">To read everything that is sent, open one of the runs and ask about it alone.</p>}
    {one && done.length > 0 && <p className="run-review-warning">This run already has an answer, and nothing has changed since. Sending it again costs money again.</p>}
    {blind.length > 0 && <p className="run-review-warning">{one ? "This trace does not contain the agent’s instructions. The model cannot tell whether they were followed." : `${plural(blind.length, "trace")} ${blind.length === 1 ? "does" : "do"} not contain the agent’s instructions. The model cannot tell whether they were followed.`}</p>}
    {partial.length > 0 && <p className="run-review-warning">{one ? partial[0].seesTools === "path" ? "Some tool results cannot be read in full, so all results are left out. Questions about them stay open." : "The tool calls cannot be read in full, so they are left out. Questions about them stay open."
      : `${plural(partial.length, "run")} will be sent without some tool evidence, because it cannot be read in full.`}</p>}
    {refused.length > 0 && <div className="run-review-warning"><p>{one ? "This run cannot be sent:" : `${plural(refused.length, "run")} cannot be sent:`}</p>
      <ul>{refused.map(run => <li key={run.runId}>{one ? "" : `${names?.get(run.runId) ?? run.runName}: `}{run.reason}</li>)}</ul></div>}
    {!one && done.length > 0 && <label htmlFor={again} className="run-review-choice"><input id={again} type="checkbox" className="rp-checkbox" checked={includeReviewed} disabled={busy} onChange={event => setIncludeReviewed(event.target.checked)} />
      Also ask again about {plural(done.length, "run")} that already {done.length === 1 ? "has" : "have"} an answer</label>}
    {blocked && !(refused.length && !chosen.length) && <p role="alert" className="run-review-error">{blocked}{plan.unavailable && <> <Link to="/settings">Open Settings</Link></>}</p>}
    {error && <p ref={failure} tabIndex={-1} role="alert" className="run-review-error">{error}</p>}
    <div className="run-review-actions">
      <Button size="sm" variant="primary" loading={busy} disabled={blocked !== null} onClick={() => onSend(chosen.map(run => ({ runId: run.runId, fingerprint: run.fingerprint!, again: run.reviewed })), limit!.usd)}>
        {limit === null || !chosen.length ? "Send" : `Send ${one ? "" : `${plural(chosen.length, "run")} `}for at most ${limit.text}`}</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
    </div>
  </section>;
}

export function AiAnswers({ review, stale, onLeave, newTab }: { review: AiReview; stale: boolean; onLeave: () => void; newTab: boolean }) {
  return <div className="run-review-answers">
    {stale && <p className="run-review-warning">What would be sent has changed since this answer. Ask again for a current one.</p>}
    {review.unconfirmed && <p className="run-review-warning">The model could not be asked a second time, so {review.findings.length === 1 ? "this problem rests" : "these problems rest"} on one answer.</p>}
    {review.findings.length > 0 && <ul className="run-review-findings">{review.findings.map(finding => <FindingCard key={finding.id} finding={finding} runId={review.runId} onLeave={onLeave} newTab={newTab} />)}</ul>}
    {review.met.length > 0 && <ul className="run-review-areas" aria-label="Answered yes">{review.met.map(text => <li key={text} data-state="clear"><Check aria-hidden="true" /><p>{text}</p></li>)}</ul>}
    {review.unknown.length > 0 && <ul className="run-review-areas" aria-label="Could not be answered">{review.unknown.map(({ question, note }) => <li key={question} data-state="notChecked"><CircleHelp aria-hidden="true" /><p><strong>{question}: could not tell.</strong>{note && ` ${note}`}</p></li>)}</ul>}
    <p className="run-review-meta">{review.model} · {new Date(review.reviewedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}{review.usage?.costUsd != null && ` · ${spentText(review.usage.costUsd)}`}. A model can be wrong{review.findings.some(finding => finding.steps.length) ? ", so open the step before you act on an answer." : ", so read the run before you act on an answer."}</p>
  </div>;
}
