import { useDeferredValue, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { usePolledQuery } from "../../hooks/use-polled-query";
import { ArrowRight } from "lucide-react";
import { COMPARISON_MODELS, COMPARISON_OUTPUT_TOKEN_LIMIT, newestFirst } from "../../../../src/prompts/comparison-types";
import { evaluationsApi } from "../../api/evaluations";
import { promptRunsApi, type PromptRunPreviewRequest, type PromptRunRequest, type PromptVariable } from "../../api/evaluations-g";
import { ApiError } from "../../api/request";
import { useRunPhantomEvent } from "../../hooks/use-runphantom-ws";
import { ago } from "../../utils/helpers";
import { promptJudgeText } from "../evaluations/judge-text";
import { Button } from "../ui/button";
import { Field, Input, Select } from "../ui/input";
import type { PromptRevision } from "./client";
import { costText, formProblem, shortName, initialForm, modelKey, paysJudges, startProblem, suggestedLimit, targetOf, usd, usesTemperature, type RunForm } from "./prompt-run-form";
import { beginStart, endStart, forgetRefusal, giveUpStart, usePromptStart } from "./prompt-starts";
import { promptRunsKey, usePromptRuns, PromptRunResult, PromptRunStatus } from "./PromptRunResult";
import { PROVIDER_NAMES } from "../evaluations/judge-text";
import "./prompt-runs.css";

const SOURCES: Array<[PromptVariable["from"], string]> = [["input", "The case input"], ["inputJson", "One field of the input"], ["text", "The same text for every case"]];
function VariableField({ name, value, onChange }: { name: string; value: PromptVariable | null; onChange: (value: PromptVariable) => void }) {
  const id = useId();
  const choose = (from: string) => { if (from === "input") onChange({ from }); if (from === "inputJson") onChange({ from, path: "" }); if (from === "text") onChange({ from, text: "" }); };
  return <div className="prompt-variable-row">
    <Field label={<><code>{`{{${name}}}`}</code> is filled with</>} htmlFor={id}><Select id={id} value={value?.from ?? ""} onChange={event => choose(event.target.value)}>{!value && <option value="">Choose…</option>}{SOURCES.map(([from, label]) => <option key={from} value={from}>{label}</option>)}</Select></Field>
    {value?.from === "inputJson" && <Field label={`Field for ${name}`} htmlFor={`${id}-path`} hint="For JSON inputs. Separate names with dots, such as customer.name."><Input id={`${id}-path`} value={value.path} maxLength={1024} placeholder="customer.name" onChange={event => onChange({ from: "inputJson", path: event.target.value })} /></Field>}
    {value?.from === "text" && <Field label={`Text for ${name}`} htmlFor={`${id}-text`}><Input id={`${id}-text`} value={value.text} maxLength={4096} onChange={event => onChange({ from: "text", text: event.target.value })} /></Field>}
  </div>;
}

export function PromptRunPanel({ source, unsaved, runId, onRun }: { source: PromptRevision; unsaved: boolean; runId: string | null; onRun: (id: string | null, replace?: boolean) => void }) {
  const runs = usePromptRuns(source.id);
  const datasets = usePolledQuery({ queryKey: ["evaluations", "datasets"], queryFn: evaluationsApi.datasets, refetchInterval: 10_000, refetchOnWindowFocus: "always" });
  const [started, setStarted] = useState<string | null>(null);
  useRunPhantomEvent("clear", () => { if (runId) onRun(null, true); });
  const open = (id: string) => { setStarted(id); onRun(id); };
  const usable = datasets.data?.filter(item => item.caseCount > 0) ?? [], earlier = runs.data ?? [];
  return <section className="prompt-panel" aria-labelledby="prompt-run-title">
    <header><h2 id="prompt-run-title">Run on a dataset</h2><p>Send revision {source.revision} to a model once for every case, then check the answers. This tests the prompt and model only, not your agent&apos;s tools.</p>
      {unsaved && <p className="prompt-notice" data-tone="warning">You have unsaved changes. They are not part of revision {source.revision}.</p>}</header>
    {runId && <PromptRunResult key={runId} runId={runId} promptId={source.id} focus={started === runId} />}
    {datasets.isPending || runs.isPending ? <p role="status" className="prompt-muted">Loading your datasets…</p>
      : !datasets.data || !runs.data ? <p role="alert" className="prompt-notice" data-tone="danger">Could not load your datasets. {(datasets.error ?? runs.error)?.message}<Button size="lg" variant="outline" onClick={() => { void datasets.refetch(); void runs.refetch(); }}>Try again</Button></p>
      : !usable.length ? <div className="prompt-panel-empty"><h3>No cases to run yet</h3><p>A dataset holds the questions you care about and the checks for each answer.</p><Button size="lg" variant="outline" asChild><Link to="/evaluations/datasets">Create a dataset</Link></Button></div>
      : <RunSetup key={`${source.id}:${source.revision}`} source={source} datasets={usable} initial={initialForm(source.variableNames, earlier[0])} onStarted={open} />}
    {!!earlier.length && <section className="prompt-run-history" aria-label="Earlier prompt runs"><h3>Runs of this prompt</h3><ul>{earlier.map(run => <li key={run.id}><button type="button" aria-pressed={run.id === runId} onClick={() => { if (run.id === runId) onRun(null); else open(run.id); }}>
      <span><strong>{run.name}</strong><small>Revision {run.request.revision} · {run.datasetName} · {run.request.target.model} · {ago(run.createdAt)}</small></span><span><PromptRunStatus run={run} /><small>{costText(run)}</small></span></button></li>)}</ul></section>}
  </section>;
}

function RunSetup({ source, datasets, initial, onStarted }: { source: PromptRevision; datasets: Array<{ id: string; name: string; latestVersion: number; caseCount: number }>; initial: RunForm; onStarted: (id: string) => void }) {
  const id = useId(), client = useQueryClient(), [form, setForm] = useState(() => ({ ...initial, datasetId: datasets.some(item => item.id === initial.datasetId) ? initial.datasetId : datasets[0].id })), [limit, setLimit] = useState("0"), [judge, setJudge] = useState({ given: "", limit: "0.25" });
  const change = (next: Partial<RunForm>) => { setForm(current => ({ ...current, ...next })); };
  // The list is read again while the form is open. It may bring a new revision, but never another dataset.
  const dataset = datasets.find(item => item.id === form.datasetId);
  useEffect(() => { if (!dataset) setLimit("0"); }, [dataset]);
  const revision = useQuery({ queryKey: ["evaluations", "revision", dataset?.id, dataset?.latestVersion], queryFn: () => evaluationsApi.revision(dataset!.id, dataset!.latestVersion), enabled: !!dataset });
  const problem = dataset ? formProblem(form) : "The dataset you chose was removed or has no cases any more. Choose another one.", hash = revision.data?.hash;
  const request: PromptRunPreviewRequest | null = problem || !hash || !dataset ? null : { promptId: source.id, revision: source.revision, datasetId: dataset.id, version: dataset.latestVersion, datasetHash: hash, target: targetOf(form.model),
    options: { maxOutputTokens: Number(form.maxOutputTokens), temperature: usesTemperature(form.model) ? Number(form.temperature) : 0 }, variables: form.variables as Record<string, PromptVariable> };
  const wanted = JSON.stringify(request), settled = useSettled(wanted);
  const preview = useQuery({ queryKey: ["evaluations", "prompt-run-preview", settled], queryFn: ({ signal }) => promptRunsApi.preview(JSON.parse(settled) as PromptRunPreviewRequest, signal), enabled: settled !== "null", placeholderData: keepPreviousData, retry: false, gcTime: 0, staleTime: 0 });
  // An answer to an earlier form must never be what the person agrees to.
  const current = wanted === settled && wanted !== "null" && !preview.isPlaceholderData && !preview.isError ? preview.data : undefined, shown = wanted === "null" ? undefined : preview.data;
  // After a lost reply the run may have started. Sending the same request again finds it instead of paying twice.
  const pending = usePromptStart(source.id), lost = !!pending?.lost, limitField = useRef<HTMLInputElement>(null), findButton = useRef<HTMLButtonElement>(null), mounted = useRef(false);
  const [stranded, setStranded] = useState<{ to: "find" | "limit" } | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; forgetRefusal(source.id); }; }, [source.id]);
  // The button that was pressed may be gone or disabled now. Someone who has moved on is left alone.
  useEffect(() => { if (stranded && (!document.activeElement || document.activeElement === document.body || document.activeElement.matches(":disabled"))) (stranded.to === "find" ? findButton : limitField).current?.focus(); }, [stranded]);
  const start = useMutation({
    mutationFn: (body: PromptRunRequest) => { beginStart(body); return promptRunsApi.start(body); },
    onSuccess: (run, body) => { endStart(body, "started"); setLimit("0"); setJudge(value => ({ ...value, given: "" })); void client.invalidateQueries({ queryKey: promptRunsKey(source.id) }); if (mounted.current) onStarted(run.id); },
    onError: (cause, body) => {
      const refused = cause instanceof ApiError && cause.status < 500; endStart(body, refused ? { refused: cause.message } : "lost"); setStranded({ to: refused ? "limit" : "find" });
      void client.invalidateQueries({ queryKey: refused ? ["evaluations", "datasets"] : promptRunsKey(source.id) });
    },
  });
  const send = () => start.mutate({ ...request!, name: `${shortName(source.name, 70)} · revision ${source.revision} · ${request!.target.model}`, operationKey: crypto.randomUUID(), maxCostUsd: Number(limit),
    ...(current!.judgeCalls ? { judgeConsent: { maxCalls: current!.judgeCalls, maxCostUsd: paysJudges(current!) ? Number(judge.limit) : 0 } } : {}) });
  // The box stands for exactly this sentence and this dataset revision. When either changes, it is open again.
  const terms = current?.judgeCalls ? `${promptJudgeText(current.judges)} Up to ${current.judgeCalls} ${current.judgeCalls === 1 ? "call" : "calls"}${paysJudges(current) ? ` and $${judge.limit}` : ""}.` : "", agreement = `${wanted} ${terms}`, agreed = !!terms && judge.given === agreement;
  const blocked = problem ?? (revision.isError ? "The dataset could not be loaded." : preview.isError ? "Fix the problem above first." : startProblem(current, limit, { given: agreed, limit: judge.limit }));
  const suggestion = current && !current.blocked ? suggestedLimit(current.reservedCostUsd) : null, names = new Map(revision.data?.cases.map(item => [item.id, item.name]));
  return <>
  <fieldset className="prompt-run-setup" disabled={lost} aria-label="Prompt run settings">
    <div className="prompt-run-form">
      <Field label="Dataset" htmlFor={`${id}-dataset`} hint={dataset && `${dataset.caseCount === 1 ? "1 case" : `${dataset.caseCount} cases`}, revision ${dataset.latestVersion}`}><Select id={`${id}-dataset`} value={dataset?.id ?? ""} onChange={event => change({ datasetId: event.target.value })}>{!dataset && <option value="">Choose…</option>}{datasets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></Field>
      {source.variableNames.map(name => <VariableField key={name} name={name} value={form.variables[name] ?? null} onChange={value => change({ variables: { ...form.variables, [name]: value } })} />)}
      <Field label="Model" htmlFor={`${id}-model`}><Select id={`${id}-model`} value={form.model} onChange={event => change({ model: event.target.value })}>{newestFirst(COMPARISON_MODELS).map(item => <option key={modelKey(item)} value={modelKey(item)}>{item.model}</option>)}</Select></Field>
      <div className="prompt-form-row">
        <Field label="Longest answer" htmlFor={`${id}-tokens`} hint={`In tokens, up to ${COMPARISON_OUTPUT_TOKEN_LIMIT}`}><Input id={`${id}-tokens`} inputMode="numeric" value={form.maxOutputTokens} onChange={event => change({ maxOutputTokens: event.target.value })} /></Field>
        <Field label="Temperature" htmlFor={`${id}-temperature`} hint={usesTemperature(form.model) ? "0 for steady answers, 1 for varied" : "This model sets its own"}><Input id={`${id}-temperature`} inputMode="decimal" disabled={!usesTemperature(form.model)} value={usesTemperature(form.model) ? form.temperature : ""} onChange={event => change({ temperature: event.target.value })} /></Field>
      </div>
    </div>
    <div className="prompt-run-preview" aria-label="What will be sent" role="group" aria-busy={!current && !problem}>
      <h3>What will be sent</h3>
      {problem ? <p role={dataset ? undefined : "alert"} className={dataset ? "prompt-muted" : "prompt-notice"} data-tone={dataset ? undefined : "warning"}>{problem}</p> : revision.isError ? <p role="alert" className="prompt-notice" data-tone="danger">Could not load the dataset. {revision.error.message}</p>
        : preview.isError ? <p role="alert" className="prompt-notice" data-tone="danger">{preview.error.message}<Button size="lg" variant="outline" onClick={() => { void client.invalidateQueries({ queryKey: ["evaluations", "datasets"] }); void preview.refetch(); }}>Try again</Button></p>
        : !shown ? <p role="status" className="prompt-muted">Filling the prompt…</p> : <>
        <p className="prompt-run-total">{!current ? "Working out the calls and the cost…" : <><strong>{shown.calls === 1 ? "1 call" : `${shown.calls} calls`}</strong> to {request?.target.model}, at most <strong>{usd(shown.reservedCostUsd)}</strong></>}</p>
        {shown.warnings.map(warning => <p key={warning} className="prompt-notice" data-tone="warning">{warning}</p>)}
        {!!shown.refused.length && <details className="prompt-notice" data-tone="warning"><summary>{shown.refused.length === 1 ? "1 case cannot be sent" : `${shown.refused.length} cases cannot be sent`}</summary><ul>{shown.refused.map(item => <li key={item.caseId}><strong>{names.get(item.caseId) ?? "Case"}</strong> {item.reason}</li>)}</ul></details>}
        {shown.samples.map(sample => <figure key={sample.caseId}><figcaption>{sample.caseName}</figcaption><pre tabIndex={0} aria-label={`Filled prompt for ${sample.caseName}`}>{sample.text}</pre></figure>)}
        {shown.calls > shown.samples.length && <p className="prompt-muted">And {shown.calls - shown.samples.length} more, filled in the same way.</p>}
      </>}
    </div>
    <div className="prompt-run-start">
      <Field label="Cost limit (USD)" htmlFor={`${id}-limit`} hint="Calls stop before this amount could be passed."><div className="prompt-limit"><Input ref={limitField} id={`${id}-limit`} inputMode="decimal" value={limit} onChange={event => setLimit(event.target.value)} />{suggestion !== null && Number(limit) !== suggestion && <Button size="lg" variant="outline" onClick={() => { setLimit(String(suggestion)); limitField.current?.focus(); }}>Allow up to ${suggestion.toFixed(2)}</Button>}</div></Field>
      {!!current?.judgeCalls && <fieldset className="prompt-consent"><legend>Model judge</legend>
        <p>{current.judgeCalls === 1 ? "1 check is" : `${current.judgeCalls} checks are`} decided by another model after the answers arrive.</p>
        <ul>{current.judges.map(({ provider, model, calls }) => <li key={`${provider}/${model}`}><strong>{provider === "local" ? "Local model" : PROVIDER_NAMES[provider]}, {model}</strong> {calls === 1 ? "1 call" : `${calls} calls`}</li>)}</ul>
        {paysJudges(current) && <Field label="Judge limit (USD)" htmlFor={`${id}-judge`}><Input id={`${id}-judge`} inputMode="decimal" value={judge.limit} onChange={event => setJudge({ given: "", limit: event.target.value })} /></Field>}
        <label><input type="checkbox" checked={agreed} onChange={event => setJudge(value => ({ ...value, given: event.target.checked ? agreement : "" }))} /><span>{terms}</span></label>
      </fieldset>}
      <div className="prompt-start-action"><Button size="lg" loading={!!pending?.sending && !lost} disabled={!!blocked} aria-describedby={blocked ? `${id}-blocked` : undefined} onClick={send}><ArrowRight aria-hidden="true" />{current ? `Send ${current.calls === 1 ? "1 prompt" : `${current.calls} prompts`}` : "Send prompts"}</Button>
        {blocked && <p id={`${id}-blocked`} className="prompt-save-reason">{blocked}{current?.blocked?.includes("key is saved") && <> <Link to="/settings">Open Settings</Link></>}</p>}</div>
      {!blocked && current && Number(limit) < current.reservedCostUsd && <p role="status" className="prompt-notice" data-tone="warning">This limit may not cover every case. Calls stop when it is reached, and the other cases are not sent.</p>}
      {pending?.refused && <p role="alert" className="prompt-notice" data-tone="danger">{pending.refused}</p>}
    </div>
  </fieldset>
  {lost && <div role="alert" className="prompt-notice" data-tone="danger">No reply arrived, so this run may have started and may be charged. Find it before you send another one.
    <div className="prompt-actions"><Button ref={findButton} size="lg" loading={pending.sending} onClick={() => start.mutate(pending.request)}>Find the run</Button><Button size="lg" variant="outline" disabled={pending.sending} onClick={() => { giveUpStart(source.id); setStranded({ to: "limit" }); }}>Start over and risk paying twice</Button></div></div>}
  </>;
}
/** Waits until typing pauses. */
function useSettled(value: string): string {
  const [settled, setSettled] = useState(value), deferred = useDeferredValue(value);
  useEffect(() => { const timer = window.setTimeout(() => setSettled(deferred), 250); return () => window.clearTimeout(timer); }, [deferred]);
  return settled;
}
