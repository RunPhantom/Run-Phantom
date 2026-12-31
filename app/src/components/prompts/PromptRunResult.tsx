import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { usePolledQuery } from "../../hooks/use-polled-query";
import { Square } from "lucide-react";
import { evaluationsApi, type Experiment } from "../../api/evaluations";
import { promptRunsApi, type PromptRunView } from "../../api/evaluations-g";
import { ago } from "../../utils/helpers";
import { ApiError } from "../../api/request";
import { StatusPill, type Status as Tone } from "../ui/badge";
import { Button } from "../ui/button";
import { costText, isRunning } from "./prompt-run-form";

export const promptRunsKey = (promptId: string) => ["evaluations", "prompt-runs", promptId];
/** The list of one prompt. A run can also start or finish in another tab. */
export function usePromptRuns(promptId: string) {
  return usePolledQuery({ queryKey: promptRunsKey(promptId), queryFn: ({ signal }) => promptRunsApi.list(promptId, signal), refetchInterval: ({ state }) => state.data?.some(isRunning) ? 2000 : 10_000, refetchOnWindowFocus: "always" });
}
export const isGrading = (experiment: Experiment | undefined) => experiment?.status === "queued" || experiment?.status === "running";
export const isRemoved = (cause: unknown) => cause instanceof ApiError && cause.status === 404;
/** A prompt run ends when its last answer is there. A model judge can still be reading them then. */
export function useExperiment(experimentId: string | null) {
  return useQuery({ queryKey: ["evaluations", "experiment", experimentId], queryFn: ({ signal }) => evaluationsApi.experiment(experimentId!, signal), enabled: experimentId !== null, refetchInterval: ({ state }) => isGrading(state.data) ? 700 : false });
}
const runKey = (runId: string) => ["evaluations", "prompt-run", runId];
const RUN_STATUS: Record<PromptRunView["status"], [string, Tone]> = { queued: ["Waiting", "neutral"], running: ["Running", "accent"], completed: ["Finished", "success"], cancelled: ["Stopped", "neutral"], interrupted: ["Interrupted", "warning"] };
const CASE_STATUS: Record<PromptRunView["cases"][number]["status"], [string, Tone]> = { notStarted: ["Waiting", "neutral"], running: ["Running", "accent"], completed: ["Answered", "success"], failed: ["No answer", "danger"], notSent: ["Not sent", "warning"] };

export function PromptRunStatus({ run }: { run: PromptRunView }) {
  const [label, tone] = RUN_STATUS[run.status];
  return <StatusPill status={tone} live={run.status === "running"}>{label}</StatusPill>;
}
/** `focus` moves the reader to a run that they have just started. */
export function PromptRunResult({ runId, promptId, focus }: { runId: string; promptId: string; focus: boolean }) {
  const client = useQueryClient(), heading = useRef<HTMLHeadingElement>(null);
  const query = useQuery({ queryKey: runKey(runId), queryFn: async ({ signal }) => {
    const run = await promptRunsApi.get(runId, signal);
    if (!isRunning(run)) { void client.invalidateQueries({ queryKey: promptRunsKey(run.request.promptId) }); void client.invalidateQueries({ queryKey: ["evaluations", "experiments"] }); }
    return run;
  }, refetchInterval: ({ state }) => isRunning(state.data) ? 700 : false, retry: 1 });
  const run = query.data, experimentId = run?.experimentId ?? null;
  const experiment = useExperiment(experimentId);
  const stop = useMutation({ mutationFn: () => promptRunsApi.cancel(runId), onSuccess: value => { client.setQueryData(runKey(runId), value); void client.invalidateQueries({ queryKey: promptRunsKey(value.request.promptId) }); heading.current?.focus(); } });
  const loaded = !!run;
  useEffect(() => { if (loaded && focus) { heading.current?.focus({ preventScroll: true }); heading.current?.scrollIntoView({ block: "center" }); } }, [loaded, focus]);
  if (!run) return query.isError ? <p role="alert" className="prompt-notice" data-tone="danger">This prompt run could not be loaded. It may have been removed. {query.error.message}</p>
    : <p role="status" className="prompt-muted">Loading the prompt run…</p>;
  const count = (...statuses: string[]) => run.cases.filter(item => statuses.includes(item.status)).length;
  const answered = count("completed"), done = run.cases.length - count("notStarted", "running"), missing = count("failed", "notSent"), summary = experiment.data?.summary, grading = isGrading(experiment.data);
  const removed = isRemoved(experiment.error), unread = !experiment.data && experiment.isError && !removed;
  return <section className="prompt-run-result" aria-label="Prompt run">
    <header><div><h3 ref={heading} tabIndex={-1}>{run.name}</h3><p>{run.datasetName} · {run.request.target.model} · {ago(run.createdAt)}</p></div>
      <div className="prompt-actions"><PromptRunStatus run={run} />{isRunning(run) && <Button size="lg" variant="outline" loading={stop.isPending} onClick={() => stop.mutate()}><Square aria-hidden="true" />Stop</Button>}
        {experimentId && <Button size="lg" asChild><Link to={`/evaluations/experiments/${experimentId}`}>Open results</Link></Button>}</div></header>
    {run.request.promptId !== promptId && <p className="prompt-notice" data-tone="warning">This run belongs to another prompt, {run.promptName}.</p>}
    {isRunning(run) && <progress aria-label="Finished cases" max={run.cases.length} value={done} />}
    <dl className="prompt-facts">
      <div><dt>Answered</dt><dd>{answered} of {run.cases.length}</dd></div>
      <div><dt>Checks</dt><dd>{summary && !grading ? `${experiment.data!.status === "cancelled" ? "Grading was stopped. " : ""}${summary.pass} passed, ${summary.fail} failed, ${summary.inconclusive} could not be checked` : removed ? "The experiment was removed" : unread ? "Could not be loaded" : experimentId || isRunning(run) ? "Not graded yet" : "Not graded"}</dd></div>
      <div><dt>Cost</dt><dd>{costText(run)}</dd></div>
    </dl>
    {unread && <p role="alert" className="prompt-notice" data-tone="danger">Could not load the results. {experiment.error!.message}<Button size="lg" variant="outline" loading={experiment.isFetching} onClick={() => { void experiment.refetch(); }}>Try again</Button></p>}
    {stop.isError && <p role="alert" className="prompt-notice" data-tone="danger">The run could not be stopped. {stop.error.message}</p>}
    {run.note && <p className="prompt-notice" data-tone="warning">{run.note}</p>}
    {run.status === "cancelled" && <p className="prompt-notice">You stopped this run. Answers that had arrived are saved as runs, and nothing was graded.</p>}
    {run.status === "interrupted" && <p className="prompt-notice" data-tone="warning">Run Phantom stopped during this run. Nothing was sent again, and nothing was graded.</p>}
    {run.status === "completed" && missing > 0 && experimentId && <p className="prompt-notice" data-tone="warning">{missing === 1 ? "1 case has" : `${missing} cases have`} no answer. The results count {missing === 1 ? "it" : "them"} as Could not check.</p>}
    <p role="status" className="sr-only">{isRunning(run) ? `${done} of ${run.cases.length} cases finished.` : `${RUN_STATUS[run.status][0]}. ${answered} of ${run.cases.length} cases answered.`}</p>
    <ul className="prompt-run-cases" aria-label="Cases of this prompt run">{run.cases.map(item => { const [label, tone] = CASE_STATUS[item.status]; return <li key={item.caseId}>
      <div><strong>{item.caseName}</strong>{item.reason && <p>{item.reason}</p>}</div>
      <StatusPill status={tone} live={item.status === "running"}>{label}</StatusPill>
      {item.runId ? <Link to={`/runs/${item.runId}`} aria-label={`Open the answer to ${item.caseName}`}>Open answer</Link> : <span aria-hidden="true" />}
    </li>; })}</ul>
  </section>;
}
