import { useEffect, useId, useRef, useState } from "react";
import { History, Play } from "lucide-react";
import type { DatasetRevision } from "../../../../src/evaluations/protocol";
import type { DatasetExecution as Execution, ExecutionCapabilities, ExecutionHistory, ExecutionRequest } from "../../../../src/evaluations/execution-protocol";
import { datasetExecutionApi } from "../../api/dataset-execution";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { DisabledReason, Field, Select } from "./field";
import { ExecutionResults } from "./ExecutionResults";
import type { ExperimentCandidates } from "./experiment-candidates";
import { executionCandidates, matchesRevision } from "./execution-candidates";

export type DatasetExecutionClient = typeof datasetExecutionApi;
type ExecutionProps = {
  revision: DatasetRevision;
  client?: DatasetExecutionClient;
  onUseCaptures?: (candidates: ExperimentCandidates) => void;
};
type Setup = Omit<ExecutionRequest, "operationKey">;
type ReadAction = "refresh" | "cancel" | "download" | "propose";
type Action = "setup" | "history" | "start" | ReadAction;
type View = { kind: "setup"; capabilities: ExecutionCapabilities } | { kind: "history"; history: ExecutionHistory };
const active = (item: Pick<Execution, "status">) => item.status === "queued" || item.status === "running";
const historyTime = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function checkIdentity(item: Execution, revision: DatasetRevision, id: string) {
  if (item.id !== id || !matchesRevision(item, revision)) {
    throw new Error("This execution belongs to a different revision.");
  }
  return item;
}

export function DatasetExecution(props: ExecutionProps) {
  const { revision } = props;
  return <DatasetExecutionForm key={`${revision.datasetId}:${revision.version}:${revision.hash}`} {...props} />;
}

function DatasetExecutionForm({ revision, client = datasetExecutionApi, onUseCaptures }: ExecutionProps) {
  const [view, setView] = useState<View | null>(null);
  const [execution, setExecution] = useState<Execution | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<Action | null>(null);
  const request = useRef<AbortController | null>(null);
  const historyButton = useRef<HTMLButtonElement>(null);
  const identity = useRef<{ signature: string; key: string } | null>(null);
  const busy = pending !== null;
  const running = !!execution && active(execution);
  const proposal = onUseCaptures && execution ? executionCandidates(execution, revision) : null;
  const configuring = view?.kind === "setup" || pending === "setup";
  useEffect(() => () => request.current?.abort(), []);

  // A poll must never replace a cancellation or another selection, even if its response arrives last.
  useEffect(() => {
    if (busy || !execution || !active(execution)) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const next = await client.get(execution.id, controller.signal);
        if (!controller.signal.aborted && !request.current) setExecution(checkIdentity(next, revision, execution.id));
      } catch {
        if (!controller.signal.aborted && !request.current) {
          setExecution(null);
          setView(null);
          setError("Could not refresh the execution. Check execution history for its latest status.");
        }
      }
    }, 1500);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [busy, client, execution, revision]);

  async function perform<T>(action: Action, work: (signal: AbortSignal) => Promise<T>, consume: (value: T) => void) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(action);
    setError("");
    try {
      const value = await work(controller.signal);
      if (!controller.signal.aborted) consume(value);
    } catch (cause) {
      if (controller.signal.aborted) return;
      setView(null);
      setExecution(null);
      const message = cause instanceof Error ? cause.message : "Execution request failed.";
      setError(action === "start" || action === "cancel" ? `${message} Check execution history before starting again. The agent may have received the request.` : message);
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending(null);
    }
  }

  function open(mode: "setup" | "history") {
    setView(null);
    setExecution(null);
    void perform(mode, async (signal): Promise<{ view: View; record: Execution | null }> => {
      const history = await client.history(revision, signal);
      const existing = history.items.find(active);
      // Opening the form recovers work already under way before asking for fresh consent.
      if (mode === "setup" && !existing) {
        return { view: { kind: "setup", capabilities: await client.capabilities(signal) }, record: null };
      }
      const latest = existing ?? history.items[0];
      const record = latest ? checkIdentity(await client.get(latest.id, signal), revision, latest.id) : null;
      return { view: { kind: "history", history }, record };
    }, value => {
      setView(value.view);
      setExecution(value.record);
      if (value.record && value.record.request.operationKey === identity.current?.key) identity.current = null;
    });
  }

  function start(options: Setup) {
    // A dropped acknowledgement can be retried with the same key without dispatching twice.
    const signature = JSON.stringify(options);
    if (identity.current?.signature !== signature) identity.current = { signature, key: crypto.randomUUID() };
    const draft = { ...options, operationKey: identity.current.key };
    void perform("start", signal => client.start(draft, signal), value => {
      if (value.request.operationKey !== draft.operationKey) throw new Error("The execution identity changed.");
      setExecution(checkIdentity(value, revision, value.id));
      identity.current = null;
      setView(null);
    });
  }

  function read(id: string, action: ReadAction = "refresh") {
    void perform(action, signal => action === "cancel" ? client.cancel(id, signal) : client.get(id, signal), value => {
      const current = checkIdentity(value, revision, id);
      setExecution(current);
      if (action === "propose") {
        const refreshed = executionCandidates(current, revision);
        if (!refreshed || !proposal || refreshed.assignments.some((item, index) => item.runId !== proposal.assignments[index]?.runId)) {
          throw new Error("The captures changed. Open execution history to review them again.");
        }
        onUseCaptures?.(refreshed);
        return;
      }
      if (action !== "download") return;
      const url = URL.createObjectURL(new Blob([JSON.stringify(current, null, 2)], { type: "application/json" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `dataset-execution-${id}.json`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }

  return <section aria-label="Explicit dataset execution" className="min-w-0 space-y-3 border-y border-rp-line-muted py-4 text-13 leading-5 [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-sm font-semibold">Advanced: send each case once and inspect the calls</h2>
      <div className="flex flex-wrap gap-2">
        <Button ref={historyButton} variant="outline" size="sm" disabled={busy} loading={pending === "history"} onClick={() => open("history")}>
          <History aria-hidden="true" />Execution history
        </Button>
        {!running && (execution || view?.kind === "history") && <Button variant="ghost" size="sm" className="px-1 sm:px-3" disabled={busy}
          onClick={() => { setExecution(null); setView(null); historyButton.current?.focus(); }}>Hide results</Button>}
      </div>
    </div>
    <p className="max-w-3xl text-rp-ink-soft"><strong>Use Run and compare to test your agent.</strong> It saves a result and compares it. This part is for looking at single calls. It sends the saved inputs from {revision.datasetName}, revision {revision.version}, to a local agent. The agent may use tools. Grading existing captured runs remains a separate action.</p>
    <label className="flex min-h-10 items-center gap-2 font-medium">
      <input type="checkbox" checked={configuring} disabled={busy || running} onChange={event => event.target.checked ? open("setup") : setView(null)} />
      Enable explicit execution for this dataset
    </label>
    {pending === "setup" && <p className="evaluation-meta" role="status">Checking local agents and recent executions…</p>}
    {view?.kind === "setup" && <ExecutionSetup revision={revision} capabilities={view.capabilities} busy={busy} onStart={start} onRecheck={() => open("setup")} />}
    {view?.kind === "history" && (view.history.items.length === 0
      ? <p role="status" className="evaluation-empty-note">No executions for this revision yet.</p>
      : <Field label="Saved execution" hint={view.history.truncated ? "Showing the latest executions for this revision." : undefined}>
        <Select className="truncate" disabled={busy} value={execution?.id ?? ""} onChange={event => read(event.target.value)}>
          {view.history.items.map(item => <option key={item.id} value={item.id}>
            {item.id.slice(0, 8)} · {historyTime.format(item.createdAt)} · {item.endpointName} · {item.id === execution?.id ? execution.status : item.status}
          </option>)}
        </Select>
      </Field>)}
    {error && <p role="alert" className="evaluation-alert">{error}</p>}
    {execution && <ExecutionResults key={execution.id} execution={execution} running={running} busy={busy} focusOnStart={!view}
      onUseCaptures={proposal ? () => read(execution.id, "propose") : undefined}
      onAction={action => read(execution.id, action)} />}
  </section>;
}

function ExecutionSetup({ revision, capabilities, busy, onStart, onRecheck }: {
  revision: DatasetRevision; capabilities: ExecutionCapabilities; busy: boolean; onStart: (options: Setup) => void; onRecheck: () => void;
}) {
  const [endpoint, setEndpoint] = useState("");
  const [concurrency, setConcurrency] = useState(1);
  const [attempts, setAttempts] = useState(1);
  const [deadline, setDeadline] = useState(30_000);
  const [permission, setPermission] = useState(false);
  const [retryPermission, setRetryPermission] = useState(false);
  const reasonId = useId();
  const selected = capabilities.endpoints.find(item => item.name === endpoint);
  const withheld = revision.cases.filter(item => item.input === null || item.sourceRedacted || item.sourceTruncated).length;
  const hasRubric = revision.cases.some(item => item.rules.some(rule => rule.kind === "rubric"));
  const { executions, attempts: saved } = capabilities.retained;
  const blocker = !revision.cases.length ? "Save at least one case first."
    : withheld === revision.cases.length ? "None of the saved inputs can be sent."
    : executions.used >= executions.limit ? `This profile already keeps ${executions.limit} saved executions. Delete a dataset that has some first.`
    : saved.used + revision.cases.length * attempts > saved.limit
      ? `Only ${plural(Math.max(0, saved.limit - saved.used), "more attempt")} can be saved. ${attempts > 1 ? "Allow fewer attempts or delete" : "Delete"} a dataset with saved executions.`
    : !selected?.available || selected.maximumAttemptCostUsd !== 0 ? "Choose an available local agent."
    : !permission ? "Confirm that the agent can act on the saved inputs."
    : attempts > 1 && !retryPermission ? "Confirm repeated actions or choose one attempt." : null;
  function resetConsent() { setPermission(false); setRetryPermission(false); }

  if (!capabilities.enabled || !capabilities.endpoints.some(item => item.available && item.maximumAttemptCostUsd === 0)) return <div className="evaluation-empty-note space-y-1">
    <p role="status" className="font-medium text-rp-ink">{capabilities.enabled ? "No local agent is available for this revision." : "Dataset execution is disabled in this daemon."}</p>
    {capabilities.reason && capabilities.reason !== "Dataset execution is disabled by the local policy." && <p>{capabilities.reason}</p>}
    <p>You can still grade captured runs in a new experiment.</p>
    {capabilities.endpoints.map(item => <p key={item.name}>{item.name} · {item.reason}</p>)}
    <details><summary>Set up a free local test agent</summary>
      <ol className="list-decimal space-y-2 pl-5">
        <li>On a POSIX host, start a test agent you control on <code>127.0.0.1</code> or <code>[::1]</code>. Use an isolated environment with free tools.</li>
        <li>Add the agent name and local URL to <code>~/.runphantom/<wbr />agents.json</code>. Keep credentials out of both files.</li>
        <li>As the daemon user, create <code>~/.runphantom/<wbr />dataset-execution-policy.json</code> with mode <code>0600</code>. Enable the same name and URL with <code>free_local</code> and both budgets set to zero.</li>
      </ol>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button size="sm" variant="outline" disabled={busy} onClick={onRecheck}>Check local policy again</Button>
        <a className="inline-flex min-h-10 items-center font-medium text-rp-blue hover:underline" target="_blank" rel="noopener noreferrer"
          href="https://github.com/RunPhantom/Run-Phantom/blob/main/docs/dataset-execution.md#register-a-test-endpoint">View the policy example and trace requirements</a>
      </div>
    </details>
  </div>;

  return <div className="space-y-4 motion-safe:animate-fade-rise">
    <Field label="Registered execution endpoint">
      <Select value={endpoint} disabled={busy} onChange={event => { setEndpoint(event.target.value); resetConsent(); }}>
        <option value="">Choose a registered endpoint</option>
        {capabilities.endpoints.map(item => <option key={item.name} value={item.name} disabled={!item.available || item.maximumAttemptCostUsd !== 0}>
          {item.name}{item.available ? "" : " (unavailable)"}
        </option>)}
      </Select>
    </Field>
    {capabilities.endpoints.filter(item => !item.available).map(item => <p key={item.name} className="evaluation-meta">{item.name} · {item.reason}</p>)}
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,196px),1fr))] gap-3">
      <Field label="Concurrent cases"><Select value={concurrency} disabled={busy} onChange={event => { setConcurrency(Number(event.target.value)); resetConsent(); }}>
        <option value={1}>1 case</option><option value={2}>2 cases</option>
      </Select></Field>
      <Field label="Maximum attempts per case"><Select value={attempts} disabled={busy} onChange={event => { setAttempts(Number(event.target.value)); resetConsent(); }}>
        <option value={1}>1 · No retry</option><option value={2}>2 · Retry once</option><option value={3}>3 · Retry twice</option>
      </Select></Field>
      <Field label="Total time limit"><Select value={deadline} disabled={busy} onChange={event => { setDeadline(Number(event.target.value)); resetConsent(); }}>
        <option value={10_000}>10 seconds</option><option value={30_000}>30 seconds</option><option value={120_000}>120 seconds</option>
      </Select></Field>
    </div>
    <div className="rounded-md border border-rp-wash-border bg-rp-wash px-4 py-3">
      <p className="font-medium">{plural(revision.cases.length, "saved case")} · Up to {plural((revision.cases.length - withheld) * attempts, "request")} · $0 authorized provider spend</p>
      <p className="mb-1 text-rp-ink-soft">The time limit includes queue time. Only a fresh matching trace can verify the result.</p>
      {withheld > 0 && <p>{plural(withheld, "case")} with missing or withheld input will show as could not check.</p>}
      {hasRubric && <p>Model judges are not asked here. Use Run and compare for them.</p>}
      <label className="flex min-h-10 items-center gap-2 py-2"><input type="checkbox" checked={permission} disabled={busy || !selected?.available} onChange={event => setPermission(event.target.checked)} />
        I allow new endpoint and tool side effects for every case.
      </label>
      {attempts > 1 && <label className="flex min-h-10 items-center gap-2 py-2"><input type="checkbox" checked={retryPermission} disabled={busy || !selected?.available} onChange={event => setRetryPermission(event.target.checked)} />
        I allow repeated side effects when an attempt fails or times out.
      </label>}
    </div>
    <div className="flex flex-wrap items-center gap-3">
      <Button loading={busy} disabled={!!blocker} aria-describedby={blocker ? reasonId : undefined} onClick={() => {
        if (busy || blocker || !selected) return;
        onStart({
          datasetId: revision.datasetId, version: revision.version, datasetHash: revision.hash, endpointName: endpoint,
          policyDigest: selected.policyDigest, concurrency, timeoutMs: deadline, maxAttempts: attempts,
          maxCostPerAttemptUsd: 0, maxTotalCostUsd: 0, allowSideEffects: true,
          ...(attempts > 1 ? { allowRetrySideEffects: true } : {}),
        });
      }}><Play aria-hidden="true" />Run frozen revision {revision.version}</Button>
      <DisabledReason id={reasonId} reason={blocker} />
    </div>
  </div>;
}
