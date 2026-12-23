import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Play } from "lucide-react";
import type { BatchRequest, DatasetCase, ExecutionBatch } from "../../../../src/evaluations/protocol";
import { evaluatorVersion } from "../../../../src/evaluations/evaluator-versions";
import { judgeInputs } from "../../../../src/evaluations/judge-request";
import { evaluationsApi, type DatasetRevision, type Experiment, type ExperimentSummary } from "../../api/evaluations";
import { executionApi } from "../../api/evaluations-d";
import { comparePath, resultPath as experimentPath } from "./run-paths";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { BatchProgress } from "./BatchProgress";
import type { ExperimentCandidates } from "./experiment-candidates";
import { DisabledReason, Field, Select } from "./field";
import { sentText } from "./judge-text";
import { StartExperiment } from "./StartExperiment";

type Source = "agent" | "captured";
/** The other side of the comparison: an experiment, "approved", or nothing. */
interface Against { id: string; name: string }
const SOURCE_KEY = "runphantom.evaluations.run-source";
function savedSource(): Source { try { return localStorage.getItem(SOURCE_KEY) === "agent" ? "agent" : "captured"; } catch { return "captured"; } }
function saveSource(source: Source) { try { localStorage.setItem(SOURCE_KEY, source); } catch { /* The choice lasts for this window only. */ } }

const stamp = () => new Date().toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const BASELINE_OPTIONS = 20, AUTOMATIC_WAIT_MS = 10_000;
function finishedPasses(experiments: readonly ExperimentSummary[]): ReadonlyMap<string, number> {
  const finished = new Map<string, number>();
  for (const { batch, status, error } of experiments) if (batch && status === "completed" && !error) finished.set(batch.id, (finished.get(batch.id) ?? 0) + 1);
  return finished;
}
/** Partial, regraded and prompt-run results never stand in for a baseline by themselves. Of a batch, one entry stands for all passes, and only when all of them finished. */
function comparable(experiments: readonly ExperimentSummary[], { datasetId, version, hash }: DatasetRevision): ExperimentSummary[] {
  // A later pass without a run for some case leaves the whole batch without a full answer.
  const finished = finishedPasses(experiments.filter(item => !item.partial));
  return experiments.filter(item => item.datasetId === datasetId && item.datasetVersion === version && item.datasetHash === hash && item.status === "completed" && !item.error
    && !item.partial && !item.derivedFrom && !item.origin && (!item.batch || item.batch.pass === 1 && finished.get(item.batch.id) === item.batch.passes)).sort((a, b) => b.createdAt - a.createdAt).slice(0, BASELINE_OPTIONS);
}
/** The first pass stands for the whole batch, so its own number would mislead. */
const titleOf = ({ name, batch }: ExperimentSummary) => batch && batch.passes > 1 ? name.replace(` · pass ${batch.pass} of ${batch.passes}`, "") : name;
/** The newest result that asked about every case. A case without a usable run did not pass either, so it must stay on offer. */
const rerunnable = (experiments: readonly ExperimentSummary[], { datasetId, version, hash }: DatasetRevision) => experiments.filter(item => item.datasetId === datasetId && item.datasetVersion === version && item.datasetHash === hash
  && item.status === "completed" && !item.error && !item.derivedFrom && !item.origin && !item.partial?.missing.some(({ reason }) => reason === "notSelected")
  && (!item.batch || item.batch.pass === 1 && finishedPasses(experiments).get(item.batch.id) === item.batch.passes)).sort((a, b) => b.createdAt - a.createdAt)[0] as ExperimentSummary | undefined;
/** Looks at every pass, because a case can fail in the second run of an experiment whose first run was clean. */
const hasUnfinished = (experiment: ExperimentSummary, experiments: readonly ExperimentSummary[]) =>
  experiments.some(item => (item.id === experiment.id || !!experiment.batch && item.batch?.id === experiment.batch.id) && item.summary.fail + item.summary.inconclusive > 0);

export interface RunAndCompareProps {
  revision: DatasetRevision; candidates?: ExperimentCandidates;
  /** Opens the page that shows the result, and closes the window. */
  onOpen: (path: string, message: string) => void;
}

export function RunAndCompare({ revision, candidates, onOpen }: RunAndCompareProps) {
  const experiments = useQuery({ queryKey: ["evaluations", "experiments"], queryFn: evaluationsApi.experiments });
  const baselines = useQuery({ queryKey: ["evaluations", "baselines", revision.datasetId], queryFn: ({ signal }) => executionApi.baselines(revision.datasetId, signal), retry: false });
  const batches = useQuery({ queryKey: ["evaluations", "batches", revision.datasetId], queryFn: ({ signal }) => executionApi.batches(revision.datasetId, signal), retry: false, gcTime: 0, staleTime: 0 });
  const capabilities = useQuery({ queryKey: ["evaluations", "execution-capabilities"], queryFn: ({ signal }) => executionApi.capabilities(signal), retry: false, gcTime: 0, staleTime: 0 });
  const ready = capabilities.data?.endpoints.some(item => item.available) ?? false;
  const [source, setSource] = useState<Source>(() => candidates ? "captured" : savedSource());
  const [suggested] = useState(() => `${revision.datasetName.slice(0, 80)} · ${stamp()}`), [typed, setName] = useState<string | null>(null);
  const [caseChoice, setCaseChoice] = useState("all"), [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [chosenBaseline, setChosenBaseline] = useState<string | null>(null);
  const [batch, setBatch] = useState<{ value: ExecutionBatch; against: Against } | null>(null), [waitingFor, setWaitingFor] = useState<{ experiment: Experiment; against: Against } | null>(null);
  const listed = experiments.data ?? [], taken = new Set(listed.map(item => item.name));
  // Two results of one minute would otherwise look the same in every list.
  const name = typed ?? (taken.has(suggested) ? `${suggested} (${Array.from({ length: taken.size + 1 }, (_, index) => index + 2).find(count => !taken.has(`${suggested} (${count})`))})` : suggested);
  const options = comparable(listed, revision);
  const approved = baselines.data?.find(item => item.endedAt === null), approvedName = approved && listed.find(item => item.id === approved.experimentId)?.name;
  const automatic = approved ? "approved" : options[0]?.id ?? "";
  const baseline = candidates && chosenBaseline === null ? "" : chosenBaseline ?? automatic, baselineId = baseline === "approved" ? approved?.experimentId : baseline || undefined;
  const latest = rerunnable(listed, revision), effective: Source = source === "agent" && ready ? "agent" : "captured";
  const failed = useQuery({ queryKey: ["evaluations", "unfinished-cases", latest?.id], enabled: caseChoice === "failed" && !!latest, queryFn: () => unfinishedCases(latest!) });
  const chosen = useMemo(() => caseChoice === "all" ? new Set(revision.cases.map(item => item.id)) : caseChoice === "some" ? picked : failed.data ?? new Set<string>(), [caseChoice, picked, revision, failed.data]);
  // The result joins the list of finished ones, so what it is compared with is fixed when it starts and never looked up again.
  const against: Against = { id: baseline, name: baseline === "approved" ? "the approved baseline" : options.find(item => item.id === baseline)?.name ?? "the baseline" };
  const reopened = batches.data?.items.find(item => item.status === "running"), found = useRef<{ value: ExecutionBatch; against: Against } | null>(null);
  if (reopened && !batch && found.current?.value.id !== reopened.id && !experiments.isLoading && !baselines.isLoading) {
    const earlier = options.find(item => item.createdAt < reopened.createdAt && item.batch?.id !== reopened.id);
    found.current = { value: reopened, against: approved ? { id: "approved", name: "the approved baseline" } : { id: earlier?.id ?? "", name: earlier?.name ?? "" } };
  }
  const active = batch ?? (reopened && found.current?.value.id === reopened.id ? found.current : null);
  const pathFor = (value: ExecutionBatch, against: string) => {
    const { experimentId: id, caseId } = value.explainedBy ?? { experimentId: value.experimentIds[0], caseId: null };
    return !id ? null : against && !value.experimentIds.includes(against) ? comparePath(against, id, caseId) : experimentPath(id, caseId);
  };

  function started(experiment: Experiment) {
    if (!baseline) onOpen(experimentPath(experiment.id), `Experiment ${experiment.name} started. Results fill in as each check finishes.`);
    else setWaitingFor({ experiment, against });
  }
  if (waitingFor) return <GradingProgress experiment={waitingFor.experiment} onFinished={() => onOpen(comparePath(waitingFor.against.id, waitingFor.experiment.id), `${waitingFor.experiment.name} is compared with ${waitingFor.against.name}.`)}
    onOpen={() => onOpen(experimentPath(waitingFor.experiment.id), `Experiment ${waitingFor.experiment.name} is still being graded.`)} />;
  if (active) return <BatchProgress key={active.value.id} initial={active.value} resultPath={value => pathFor(value, value.status === "completed" && !value.omittedCases ? active.against.id : "")}
    onAgain={() => { setBatch(null); found.current = null; void batches.refetch(); }} />;
  if (batches.isLoading || reopened) return <p role="status" className="evaluation-meta">Checking for calls that are still running…</p>;

  return <div className="space-y-5">
    <fieldset className="evaluation-source"><legend className="rp-field-label">Candidate</legend>
      {([["agent", "Run my agent", capabilities.isLoading ? "Checking for a local agent…" : ready ? "Send each case to your local agent now." : "No local agent is ready."],
        ["captured", "Captured runs", "Grade the newest matching run for each case, as it is now. No agent calls."]] as const).map(([value, label, hint]) => <label key={value}>
        <input type="radio" name="candidate-source" value={value} checked={effective === value} disabled={value === "agent" && !ready} onChange={() => { setSource(value); saveSource(value); }} />
        <strong>{label}</strong><span className="evaluation-meta">{hint}</span>
      </label>)}
    </fieldset>
    {!capabilities.isLoading && !ready && <p className="evaluation-meta">{capabilities.isError ? "Could not check for a local agent. " : "Connect a local agent to run cases from here. "}<Link to="/settings#local-agent">Open local agent settings</Link></p>}
    <div className="evaluation-run-options">
      <Field label="Cases"><Select value={caseChoice} onChange={event => setCaseChoice(event.target.value)}>
        <option value="all">All {revision.cases.length}</option>
        {latest && hasUnfinished(latest, listed) && <option value="failed">Not passed in {titleOf(latest)}</option>}
        <option value="some">Choose cases</option>
      </Select></Field>
      <Field label="Compare with"><Select value={baseline} onChange={event => setChosenBaseline(event.target.value)}>
        {approved && <option value="approved">Approved baseline: {approvedName ?? `revision ${approved.version}`}</option>}
        {options.map((item, index) => <option key={item.id} value={item.id}>{index === 0 ? `Last finished: ${titleOf(item)}` : titleOf(item)}{item.batch && item.batch.passes > 1 ? ` (${item.batch.passes} runs per case)` : ""}</option>)}
        <option value="">Nothing</option>
      </Select></Field>
    </div>
    {!approved && !options.length && !experiments.isLoading && <p className="evaluation-meta">{latest ? "No finished result has a run for every case, so there is nothing to compare with yet." : "There is nothing to compare with yet. This result can be the first."}</p>}
    {approved && baseline === "approved" && approved.version !== revision.version && <p className="evaluation-meta">The approved baseline used revision {approved.version}. The comparison can grade it again from its saved evidence.</p>}
    {caseChoice === "some" && <CasePicker cases={revision.cases} picked={picked} onChange={setPicked} />}
    {caseChoice === "failed" && failed.isLoading && <p role="status" className="evaluation-meta">Reading which cases did not pass…</p>}
    {caseChoice === "failed" && failed.data?.size === 0 && <p role="status" className="evaluation-meta">Every case passed in enough of its runs, so there is nothing to run again. Choose all cases, or some of them.</p>}
    {caseChoice === "failed" && failed.isError && <p role="alert" className="text-13 text-rp-danger">Could not read that experiment. Choose the cases instead.</p>}
    {chosen.size > 0 && chosen.size < revision.cases.length && <p className="evaluation-caution">{chosen.size} of {revision.cases.length} cases. The result cannot be used for a release gate.</p>}
    <Field label="Experiment name"><Input value={name} maxLength={100} onChange={event => setName(event.target.value)} /></Field>
    {effective === "agent"
      ? <AgentRun revision={revision} name={name} chosen={chosen} capabilities={capabilities.data!} rerunOf={caseChoice === "failed" ? latest?.id : undefined} onStarted={value => setBatch({ value, against })} />
      : <StartExperiment key={baselineId ?? ""} revision={revision} candidates={candidates} name={name} chosen={chosen} baselineId={baselineId} onStarted={started} />}
  </div>;
}

/** Counts every pass, so a case that failed once in five runs is offered again. The daemon decides this again for an agent run. */
async function unfinishedCases(experiment: ExperimentSummary): Promise<ReadonlySet<string>> {
  const ids = experiment.batch ? (await executionApi.batch(experiment.batch.id).catch(() => null))?.cases.filter(item => item.status !== "pass").map(item => item.caseId) : undefined;
  if (ids) return new Set(ids);
  const { results, partial } = await evaluationsApi.experiment(experiment.id);
  return new Set([...results.filter(item => item.status !== "pass").map(item => item.caseId), ...partial?.missing.filter(item => item.reason !== "notSelected").map(item => item.caseId) ?? []]);
}

function CasePicker({ cases, picked, onChange }: { cases: readonly DatasetCase[]; picked: ReadonlySet<string>; onChange: (picked: ReadonlySet<string>) => void }) {
  return <ul className="evaluation-case-picker" aria-label="Cases to run">{cases.map(item => <li key={item.id}><label>
    <input type="checkbox" checked={picked.has(item.id)} onChange={event => { const next = new Set(picked); if (event.target.checked) next.add(item.id); else next.delete(item.id); onChange(next); }} />
    <span className="min-w-0 [overflow-wrap:anywhere]">{item.name}</span>
  </label></li>)}</ul>;
}

function GradingProgress({ experiment, onFinished, onOpen }: { experiment: Experiment; onFinished: () => void; onOpen: () => void }) {
  const queryClient = useQueryClient(), finish = useRef(onFinished), focus = useRef<HTMLParagraphElement>(null);
  finish.current = onFinished;
  const { data = experiment, error } = useQuery({ queryKey: ["evaluations", "experiment", experiment.id], queryFn: ({ signal }) => evaluationsApi.experiment(experiment.id, signal), initialData: experiment, retry: false,
    refetchInterval: query => query.state.data?.status === "queued" || query.state.data?.status === "running" ? 400 : false });
  const done = data.status === "completed" || data.status === "cancelled";
  useEffect(() => { focus.current?.focus(); }, []);
  useEffect(() => { if (done) { void queryClient.invalidateQueries({ queryKey: ["evaluations", "experiments"] }); finish.current(); } }, [done, queryClient]);
  return <div className="space-y-4">
    <p ref={focus} tabIndex={-1} role="status" className="evaluation-focus-title text-13 font-medium">Grading {plural(data.results.length, "run")}. The comparison opens when every check has finished.</p>
    {error && <p role="alert" className="text-13 text-rp-danger">Could not read the progress. Run Phantom keeps trying.</p>}
    <Button variant="outline" onClick={onOpen}>Open the results now</Button>
  </div>;
}

function AgentRun({ revision, name, chosen, capabilities, rerunOf, onStarted }: {
  revision: DatasetRevision; name: string; chosen: ReadonlySet<string>; capabilities: Awaited<ReturnType<typeof executionApi.capabilities>>; rerunOf?: string; onStarted: (batch: ExecutionBatch) => void;
}) {
  const available = capabilities.endpoints.filter(item => item.available), reasonId = useId();
  const [endpointName, setEndpoint] = useState(available[0]?.name ?? ""), [runs, setRuns] = useState(1), [needs, setNeeds] = useState(1);
  const [concurrency, setConcurrency] = useState(1), [callTimeoutMs, setCallTimeout] = useState(60_000), [traceWait, setTraceWait] = useState("auto");
  const [accepted, setAccepted] = useState(""), [judgeAccepted, setJudgeAccepted] = useState(""), [maxCost, setMaxCost] = useState("0.25");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const identity = useRef<{ signature: string; key: string } | null>(null);
  const endpoint = available.find(item => item.name === endpointName), cases = revision.cases.filter(item => chosen.has(item.id));
  const withheld = cases.filter(item => item.input === null || item.sourceRedacted || item.sourceTruncated).length;
  const judges = cases.flatMap(item => item.rules.flatMap(rule => rule.kind === "rubric" ? [`${rule.provider === "openai" ? "OpenAI" : rule.provider === "anthropic" ? "Anthropic" : "A local model"}, ${rule.model}`] : []));
  const judgeSends = [...new Set(cases.flatMap(item => item.rules.flatMap(rule => rule.kind === "rubric" ? judgeInputs(rule, evaluatorVersion(rule)) : [])))];
  const calls = cases.length * runs, judgeCalls = judges.length * runs, priced = cases.some(item => item.rules.some(rule => rule.kind === "rubric" && rule.provider !== "local")), cost = priced ? Number(maxCost) : 0, costValid = (!priced || !!maxCost.trim()) && cost >= 0 && cost <= 5;
  // Consent covers exactly what is on the screen. Any change asks again.
  const terms = JSON.stringify([endpoint?.policyDigest, [...chosen].sort(), runs, revision.hash]), judgeTerms = JSON.stringify([terms, judgeCalls, maxCost]);
  const blocker = !cases.length ? "Choose at least one case." : withheld === cases.length ? "None of the saved inputs can be sent." : !endpoint ? "Choose an available agent." : !name.trim() ? "Name the experiment to start it."
    : accepted !== terms ? "Accept that your agent may change real data." : judgeCalls && !costValid ? "Set a cost limit from 0 to 5 USD." : judgeCalls && judgeAccepted !== judgeTerms ? "Allow the judge to receive the responses." : null;

  async function start() {
    if (busy || blocker || !endpoint) return;
    const request: Omit<BatchRequest, "operationKey"> = { datasetId: revision.datasetId, version: revision.version, datasetHash: revision.hash, endpointName, policyDigest: endpoint.policyDigest, name: name.trim(),
      runsPerCase: runs, minPassing: needs, concurrency, callTimeoutMs, traceWaitMs: traceWait === "auto" ? AUTOMATIC_WAIT_MS : Number(traceWait), ...(traceWait === "auto" || traceWait === "0" ? {} : { traceWaitFull: true }), allowSideEffects: true, ...(runs > 1 ? { allowRepeatSideEffects: true } : {}),
      ...(judgeCalls ? { judgeConsent: { maxCalls: judgeCalls, maxCostUsd: cost } } : {}), ...(rerunOf ? { rerunFailedFrom: rerunOf } : cases.length < revision.cases.length ? { caseIds: cases.map(item => item.id) } : {}) };
    // A lost answer can be asked for again with the same key, and the agent is still called only once.
    const signature = JSON.stringify(request);
    if (identity.current?.signature !== signature) identity.current = { signature, key: crypto.randomUUID() };
    setBusy(true); setError("");
    try { const batch = await executionApi.startBatch({ ...request, operationKey: identity.current.key }); identity.current = null; onStarted(batch); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Could not start these calls."); }
    finally { setBusy(false); }
  }
  const count = Array.from({ length: 10 }, (_, index) => index + 1);
  return <section aria-label="Run my agent" className="space-y-4 [overflow-wrap:anywhere]"><fieldset disabled={busy} className="min-w-0 space-y-4">
    <div className="evaluation-run-options">
      <Field label="Agent"><Select value={endpointName} onChange={event => setEndpoint(event.target.value)}>{capabilities.endpoints.map(item => <option key={item.name} value={item.name} disabled={!item.available}>{item.name}{item.available ? "" : " (not ready)"}</option>)}</Select></Field>
      <Field label="Runs per case"><Select value={runs} onChange={event => { const next = Number(event.target.value); setRuns(next); setNeeds(next); }}>{count.map(value => <option key={value} value={value}>{value}</option>)}</Select></Field>
      {runs > 1 && <Field label="Must pass"><Select value={needs} onChange={event => setNeeds(Number(event.target.value))}>{count.slice(0, runs).map(value => <option key={value} value={value}>{value} of {runs}</option>)}</Select></Field>}
    </div>
    <details><summary>More options</summary><div className="evaluation-run-options">
      <Field label="Calls at the same time"><Select value={concurrency} onChange={event => setConcurrency(Number(event.target.value))}><option value={1}>1</option><option value={2}>2</option></Select></Field>
      <Field label="Time for one call"><Select value={callTimeoutMs} onChange={event => setCallTimeout(Number(event.target.value))}>{[10, 30, 60, 120].map(value => <option key={value} value={value * 1000}>{value} seconds</option>)}</Select></Field>
      <Field label="Wait for late steps" hint="After the last reply. Nothing is sent again."><Select value={traceWait} onChange={event => setTraceWait(event.target.value)}><option value="auto">Until steps stop, up to 10 seconds</option><option value="0">Do not wait</option>{[5, 10, 20, 30].map(value => <option key={value} value={value * 1000}>Always {value} seconds</option>)}</Select></Field>
    </div></details>
    <div className="evaluation-run-summary">
      <p className="font-medium">This makes {plural(calls - withheld * runs, "agent call")}. {judgeCalls ? `Then ${plural(judgeCalls, "judge call")}.` : "No model judge is used."}</p>
      {withheld > 0 && <p>{plural(withheld, "case")} {withheld === 1 ? "has" : "have"} no input that can be sent and will show as “Could not check”.</p>}
      {runs > 1 && <p className="evaluation-meta">A case with a must-pass tag needs all {runs} runs. Failed calls are not retried, because a retry would hide an unreliable agent.</p>}
      <label className="evaluation-consent"><input type="checkbox" checked={accepted === terms} disabled={!cases.length || !endpoint} onChange={event => setAccepted(event.target.checked ? terms : "")} />
        <span>My agent may change real data during these calls{runs > 1 ? `, and repeat each change up to ${runs} times` : ""}. I accept that.</span></label>
      {judgeCalls > 0 && <>
        {priced && <Field label="Judge cost limit in USD" hint={`${[...new Set(judges)].join(" and ")}. ${plural(judgeCalls, "call")} at most.`}><Input inputMode="decimal" value={maxCost} onChange={event => setMaxCost(event.target.value)} /></Field>}
        <label className="evaluation-consent"><input type="checkbox" checked={judgeAccepted === judgeTerms} disabled={!costValid} onChange={event => setJudgeAccepted(event.target.checked ? judgeTerms : "")} />
          <span>For each run, send the judge {sentText(judgeSends)}. {priced ? `Up to $${costValid ? cost : "…"}.` : "It runs on this machine and is not priced."}</span></label>
      </>}
    </div>
    {error && <p role="alert" className="text-13 text-rp-danger">{error}</p>}
    <div className="flex flex-wrap items-center gap-3">
      <Button loading={busy} disabled={!!blocker} aria-describedby={blocker ? reasonId : undefined} onClick={() => void start()}><Play aria-hidden="true" />Start {plural(calls - withheld * runs, "agent call")}</Button>
      <DisabledReason id={reasonId} reason={!busy && blocker} />
    </div>
  </fieldset></section>;
}
