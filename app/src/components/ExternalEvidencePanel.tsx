import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { evidenceApi, type Dataset, type ExperimentSummary, type EvidenceAttachment, type EvidenceInventoryAnchor } from "../api/evaluations";
import { verificationApi } from "../api/verification";
import { usePolledQuery } from "../hooks/use-polled-query";
import { useRuns } from "../hooks/use-runs";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { PageHeader } from "./ui/typography";
import { experimentOptionLabel } from "./evaluations/BaselinePicker";
import { runOptionLabel } from "./evaluations/EvaluationOverview";
import { Field, Select } from "./evaluations/field";
import { NoWork } from "./evaluations/NoWork";
import { checkEvidenceFiles, prepareEvidenceUpload, type EvidenceFileDraft } from "./evaluations/evidence-upload";
import { EvidenceInventoryEditor, type RosterDraft } from "./evaluations/EvidenceInventoryEditor";
import { EvidenceReport } from "./evaluations/EvidenceReport";
import { CompletionEvidence, type CompletionDraft } from "./evaluations/CompletionEvidence";
import { isRefusal, useHeldDraft, useKeepWork, useUnsavedWork } from "./evaluations/unsaved-work";
import { moment } from "../utils/dates";
import "./evaluations/evidence-workspace.css";

const formats = { "junit-xml/v1": "JUnit XML", "in-toto-statement/v1": "in-toto test-result statement", "dsse-envelope/v1": "DSSE test-result envelope", "dsse-envelope-jsonl/v1": "One DSSE envelope in JSONL", "runphantom-findings-json/v1": "Finding JSON (not test execution)" };
const CONTEXT = ["anchorKind", "anchorId", "datasetVersion"], ROSTER = [...CONTEXT, "inventorySource"], REPORT = [...CONTEXT, "evidenceSet", "evidenceRevision"];
const terminal = (status?: string) => !!status && !["queued", "running"].includes(status);
function download(blob: Blob, name: string) { const url = URL.createObjectURL(blob), link = document.createElement("a"); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1_000); }

export function ExternalEvidencePanel({ datasetList, experimentList }: { datasetList: UseQueryResult<Dataset[]>; experimentList: UseQueryResult<ExperimentSummary[]> }) {
  const datasets = datasetList.isError ? [] : datasetList.data ?? [], experiments = experimentList.data ?? [];
  const [params, setParams] = useSearchParams(), client = useQueryClient();
  const requestedKind = params.get("anchorKind") ?? "run";
  const kind = ["run", "inspection", "check", "experiment", "dataset_revision"].includes(requestedKind) ? requestedKind as EvidenceInventoryAnchor["kind"] : "run";
  const id = params.get("anchorId") ?? "", datasetVersion = Number(params.get("datasetVersion") ?? 1);
  const anchor = useMemo<EvidenceInventoryAnchor | null>(() => id ? kind === "dataset_revision" ? { kind, id, version: datasetVersion } : { kind, id } : null, [id, kind, datasetVersion]);
  const attachment = anchor?.kind === "dataset_revision" ? null : anchor;
  const contextKey = JSON.stringify(anchor), [authoritySession] = useState(() => crypto.randomUUID());
  const authority = useRef({ context: contextKey, generation: 0, refusal: "" }), [, renderAuthority] = useState(0);
  if (authority.current.context !== contextKey) authority.current = { context: contextKey, generation: authority.current.generation + 1, refusal: "" };
  const authorityKey = JSON.stringify([authoritySession, contextKey, authority.current.generation]), current = useRef(authorityKey); current.current = authorityKey;
  const refused = !!authority.current.refusal;
  const experiment = kind === "experiment" ? experiments.find(item => item.id === id) : undefined;
  const inventorySource = params.get("inventorySource") === "dataset" ? "dataset" : "attachment";
  const rosterAnchor = useMemo<EvidenceInventoryAnchor | null>(() => inventorySource === "dataset" && experiment ? { kind: "dataset_revision", id: experiment.datasetId, version: experiment.datasetVersion } : anchor, [inventorySource, experiment, anchor]);
  const rosterKey = JSON.stringify(rosterAnchor);
  const setId = params.get("evidenceSet") ?? "";
  const [files, setFiles] = useState<EvidenceFileDraft[]>([]), [imported, setImported] = useState<EvidenceFileDraft[]>([]), [retainRaw, setRetainRaw] = useState(false), [useRoster, setUseRoster] = useState(true);
  const [error, setError] = useState(""), [notice, setNotice] = useState(""), [busy, setBusy] = useState(false), [acquiring, setAcquiring] = useState(false);
  const [confirm, setConfirm] = useState<"raw" | "normalized" | null>(null), [rawSource, setRawSource] = useState("");
  const [rosterDraft, holdRoster] = useHeldDraft<RosterDraft>(rosterKey), [completionDraft, holdCompletion] = useHeldDraft<CompletionDraft>(contextKey);
  const filesWaiting = files.length > 0 && files !== imported, keepWork = useKeepWork();
  const discardCompletion = useCallback(() => holdCompletion(null), [holdCompletion]);
  useUnsavedWork(!!rosterDraft, "unsaved expected roster", ROSTER);
  // Without an open report, as after a failed import, the summary waits for whichever report is chosen next.
  useUnsavedWork(!!completionDraft, "unsaved completion summary", setId ? REPORT : CONTEXT, discardCompletion);
  useUnsavedWork(filesWaiting, "chosen report files", CONTEXT);
  const completedJob = useRef(""), work = useRef<string | null>(null), upload = useRef<AbortController | null>(null);
  function advanceAuthority(refusal = "") {
    authority.current = { context: contextKey, generation: authority.current.generation + 1, refusal };
    current.current = JSON.stringify([authoritySession, contextKey, authority.current.generation]);
    upload.current?.abort(); work.current = null; completedJob.current = "";
    setBusy(false); setAcquiring(false); setConfirm(null); setRawSource(""); setNotice("");
    renderAuthority(value => value + 1);
    void client.cancelQueries({ predicate: query => query.queryKey[0] === "evidence" && query.queryKey.includes(contextKey) });
  }
  /** Ends this authority. The reader's own unsaved work waits for a retry, unless the daemon no longer has or allows its context. */
  function lose(cause: unknown) {
    if (isRefusal(cause)) { holdRoster(null); holdCompletion(null); setFiles([]); }
    advanceAuthority(cause instanceof Error ? cause.message : "Evidence authority is unavailable.");
  }
  // A refusal from any current authority read revokes every prior disclosure,
  // including successful responses or action bodies still in flight.
  async function authorizedRead<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
    try {
      const value = await read();
      if (signal.aborted || current.current !== authorityKey) throw new DOMException("Evidence context changed", "AbortError");
      return value;
    } catch (cause) {
      if (!signal.aborted && current.current === authorityKey) lose(cause);
      throw cause;
    }
  }
  const runs = useRuns(), checks = usePolledQuery({ queryKey: ["evidence", "checks"], queryFn: () => verificationApi.reports(), refetchInterval: 5_000 });
  const capabilities = useQuery({ queryKey: ["evidence", "capabilities"], queryFn: evidenceApi.capabilities, staleTime: 0 });
  const roster = useQuery({ queryKey: ["evidence", "inventory", rosterKey, contextKey, authorityKey], enabled: !!rosterAnchor && !refused, gcTime: 0, retry: false, refetchInterval: 3_000,
    queryFn: ({ signal }) => authorizedRead(() => evidenceApi.inventory(rosterAnchor!, signal), signal) });
  const history = useQuery({ queryKey: ["evidence", "history", contextKey, authorityKey], enabled: !!attachment && !refused, gcTime: 0, retry: false, refetchInterval: 5_000, queryFn: ({ signal }) => authorizedRead(() => evidenceApi.sets(attachment!, signal), signal) });
  const requestedRevision = params.get("evidenceRevision"), selectedRevision = requestedRevision && /^[1-9][0-9]*$/.test(requestedRevision) ? Number(requestedRevision) : undefined;
  const report = useQuery({ queryKey: ["evidence", "set", contextKey, authorityKey, setId, selectedRevision], enabled: !!attachment && !!setId && !refused, gcTime: 0, retry: false, refetchInterval: 5_000, queryFn: ({ signal }) => authorizedRead(() => evidenceApi.set(setId, selectedRevision, signal), signal) });
  const jobId = params.get("evidenceJob") ?? "", operationKey = params.get("evidenceOperation") ?? "";
  const status = useQuery<Awaited<ReturnType<typeof evidenceApi.job>>>({ queryKey: ["evidence", "job", contextKey, authorityKey, jobId], enabled: !!attachment && !!jobId && !refused, gcTime: 0, retry: false, refetchInterval: query => terminal(query.state.data?.job.status) ? 5_000 : 200, queryFn: ({ signal }) => authorizedRead(() => evidenceApi.job(jobId, signal), signal) });
  const rosterAuthorized = !refused && roster.isSuccess, attachmentAuthorized = !!attachment && rosterAuthorized && history.isSuccess;
  const job = attachmentAuthorized && status.isSuccess ? status.data.job : undefined;
  const reportMatches = report.data?.revision.attachment.kind === attachment?.kind && report.data?.revision.attachment.id === attachment?.id;
  const view = attachmentAuthorized && report.isSuccess && (!jobId || status.isSuccess) && reportMatches ? report.data : undefined;
  const patch = useCallback((values: Record<string, string | null>) => { setParams(previous => { const next = new URLSearchParams(previous); for (const [name, value] of Object.entries(values)) { if (value === null) next.delete(name); else next.set(name, value); } return next; }, { replace: true }); }, [setParams]);
  const follow = useCallback((values: Record<string, string | null>) => keepWork(() => patch(values)), [keepWork, patch]);
  useEffect(() => { setFiles([]); setRetainRaw(false); }, [contextKey]);
  useEffect(() => { setConfirm(null); setRawSource(""); setError(""); setNotice(""); setBusy(false); setAcquiring(false); work.current = null; completedJob.current = ""; upload.current?.abort(); }, [authorityKey]);
  useEffect(() => { current.current = authorityKey; return () => { if (current.current === authorityKey) current.current = ""; upload.current?.abort(); }; }, [authorityKey]);
  useEffect(() => {
    if (job?.status === "completed" && job.setId && completedJob.current !== job.id) {
      completedJob.current = job.id;
      if (job.setId !== setId) follow({ evidenceSet: job.setId, evidenceRevision: null });
      void client.invalidateQueries({ queryKey: ["evidence", "history", contextKey] });
      void client.invalidateQueries({ queryKey: ["evidence", "set", contextKey] });
      void client.invalidateQueries({ queryKey: ["evidence", "run-reports"] });
    }
  }, [job?.id, job?.status, job?.setId, setId, contextKey, client, follow]);
  async function perform(action: (key: string) => Promise<void>): Promise<boolean> {
    if (work.current || authority.current.refusal || current.current !== authorityKey) return false; const key = current.current; work.current = key; setBusy(true); setError("");
    try { await action(key); return current.current === key; } catch (cause) { if (current.current === key) setError(cause instanceof Error ? cause.message : "Could not complete the evidence action."); return false; }
    finally { if (work.current === key) work.current = null; if (current.current === key) { setBusy(false); setAcquiring(false); } }
  }
  function changeContext(nextKind: typeof kind, nextId = "") { patch({ anchorKind: nextKind, anchorId: nextId || null, datasetVersion: nextKind === "dataset_revision" ? "1" : null, inventorySource: null, evidenceSet: null, evidenceRevision: null, evidenceJob: null, evidenceOperation: null }); }
  async function importFiles(key: string) {
    if (!capabilities.data || !attachment) throw new Error("Choose a current attachment first.");
    const operation = crypto.randomUUID(), controller = new AbortController(); upload.current = controller; setAcquiring(true);
    follow({ evidenceOperation: operation, evidenceJob: null, evidenceSet: null, evidenceRevision: null });
    const prepared = await prepareEvidenceUpload(files, capabilities.data, { attachment, inventory: useRoster && roster.data ? { id: roster.data.id, revision: roster.data.revision } : null, retention: retainRaw ? "raw_and_normalized" : "normalized_only", operationKey: operation, signal: controller.signal });
    const receipt = await evidenceApi.upload(prepared.body, capabilities.data.transport.contentType, controller.signal);
    if (current.current === key) { setImported(files); patch({ evidenceJob: receipt.job.id }); setNotice("Report bytes accepted. Observations appear only after publication."); }
  }
  async function cancelAcquisition() {
    if (authority.current.refusal || current.current !== authorityKey) return;
    const key = current.current; upload.current?.abort();
    if (!operationKey) return;
    try { const receipt = await evidenceApi.recover(operationKey); await evidenceApi.cancel(receipt.job.id); if (current.current === key) { patch({ evidenceJob: receipt.job.id }); setNotice("Cancellation requested for the admitted operation."); } }
    catch (cause) { if (current.current === key) setNotice(cause instanceof Error && cause.message === "Evidence job not found" ? "Preparation cancelled; no admitted operation was found. You can check the operation again." : "Upload stopped. Recover the operation to check its durable state."); }
  }
  const source = kind === "experiment" ? experimentList : kind === "check" ? checks : kind === "dataset_revision" ? datasetList : runs;
  const choices = kind === "experiment" ? experiments.map(item => ({ id: item.id, name: experimentOptionLabel(item) })) : kind === "check" ? (checks.isError ? [] : checks.data ?? []).map(item => ({ id: item.id, name: `${item.name || item.id} · ${moment(item.createdAt)}` })) : kind === "dataset_revision" ? datasets.map(item => ({ id: item.id, name: item.name })) : (runs.isError ? [] : runs.data ?? []).map(item => ({ id: item.id, name: runOptionLabel(item) }));
  const knownAnchor = !!anchor && choices.some(item => item.id === id), currentInventory = rosterAuthorized ? roster.data : null;
  const queryError = capabilities.error ?? roster.error ?? history.error ?? report.error ?? status.error ?? source.error;
  const incompatible = attachmentAuthorized && report.isSuccess && !reportMatches;
  const rosterTooLate = !!experiment && inventorySource === "dataset" && !!currentInventory && currentInventory.createdAt >= experiment.createdAt;
  const active = !!job && !terminal(job.status), blocked = busy || active || !knownAnchor || roster.isFetching || !attachmentAuthorized;
  const latest = history.isError ? undefined : history.data?.items.find(item => item.id === setId)?.revision;
  return <div className="evidence-workspace" data-testid="evidence-workspace">
    <PageHeader className="evidence-intro" eyebrow="Evaluations" title="External reports" description="Bring test reports into captured work. See the observations, the missing sources, and the limits of what they prove." />
    {(error || authority.current.refusal || queryError || incompatible) && <div role="alert" className="evidence-alert"><div><p>{error || authority.current.refusal || queryError?.message || "This report belongs to another attachment. Choose its current context to review it."}</p>{refused && (rosterDraft || completionDraft || filesWaiting) && <p>Your unsaved work is kept. Refresh evidence to continue.</p>}</div><Button variant="outline" onClick={() => { setError(""); if (refused) advanceAuthority(); else void client.invalidateQueries({ predicate: query => query.queryKey[0] === "evidence" && query.queryKey.includes(contextKey) }); void source.refetch(); void capabilities.refetch(); }}>Refresh evidence</Button></div>}
    {notice && <p role="status" className="evidence-notice">{notice}</p>}
    <section className="evidence-panel" aria-label="Evidence context"><div className="evidence-section-heading"><h2>Attach to existing work</h2><p>Report imports never replace the original machine verdict.</p></div><div className="evidence-grid"><Field label="Context type"><Select value={kind} disabled={busy || active} onChange={event => changeContext(event.target.value as typeof kind)}><option value="run">Captured run</option><option value="inspection">Run inspection</option><option value="check">Saved check</option><option value="experiment">Frozen experiment</option><option value="dataset_revision">Plan a dataset roster</option></Select></Field><Field label={kind === "dataset_revision" ? "Roster dataset" : "Evidence attachment"}><Select value={id} disabled={busy || active} onChange={event => changeContext(kind, event.target.value)}><option value="">Choose existing {kind === "dataset_revision" ? "dataset" : "work"}</option>{choices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</Select></Field>{kind === "dataset_revision" && <Field label="Roster dataset revision"><Input type="number" min={1} max={datasets.find(item => item.id === id)?.latestVersion ?? 1} value={datasetVersion} disabled={busy} onChange={event => patch({ datasetVersion: event.target.value })} /></Field>}</div>
      {!choices.length && <NoWork kind={kind} list={source} />}
      {attachment && <div className="evidence-grid evidence-history"><Field label="Saved external report"><Select value={setId} disabled={busy || active || !attachmentAuthorized} onChange={event => patch({ evidenceSet: event.target.value || null, evidenceRevision: null, evidenceJob: null, evidenceOperation: null })}><option value="">{history.isLoading ? "Loading saved reports…" : "Choose a saved report"}</option>{attachmentAuthorized && history.data?.items.map(item => <option key={item.id} value={item.id}>{moment(item.createdAt)} · {item.id.slice(0, 12)} · r{item.revision}</option>)}</Select></Field>{view && <Field label="Evidence revision"><Input type="number" min={1} max={latest} value={view.revision.revision} disabled={busy || active} onChange={event => patch({ evidenceRevision: event.target.value })} /></Field>}</div>}
      {attachmentAuthorized && !history.data?.items.length && <p className="evidence-empty">No saved external reports for this attachment yet.</p>}{attachmentAuthorized && history.data?.truncated && <p className="evidence-meta">Showing the newest 50 report sets. Older revisions of a selected set remain available by revision number.</p>}
    </section>
    {knownAnchor && rosterAuthorized && <section className="evidence-panel" aria-label="Expected report inventory"><div className="evidence-row"><div><h2>Expected report inventory</h2><p className="evidence-meta">Declare the full source roster independently of the selected files.</p></div><span className="evidence-badge">{currentInventory ? `Revision ${currentInventory.revision} · ${currentInventory.declaration}` : "Not declared"}</span></div>{experiment && <Field label="Inventory source"><Select value={inventorySource} disabled={busy || active || !!operationKey} onChange={event => patch({ inventorySource: event.target.value })}><option value="attachment">This experiment (retrospective)</option><option value="dataset">Frozen dataset revision {experiment.datasetVersion} (prospective)</option></Select></Field>}{currentInventory && <p className="evidence-roster-summary">{currentInventory.expected.map(item => `${item.shardId} (${item.kind})`).join(" · ")}</p>}{rosterTooLate && <p className="evidence-reasons">This dataset roster was declared after the experiment. It cannot bind to this import; prepare it before starting a later experiment.</p>}<EvidenceInventoryEditor key={rosterKey} inventory={currentInventory ?? null} prospective={rosterAnchor?.kind === "dataset_revision"} busy={busy || active} draft={rosterDraft} onDraft={holdRoster} onSave={(revision, expected) => perform(async key => { await evidenceApi.saveInventory(rosterAnchor!, revision, expected); if (current.current === key) { await client.invalidateQueries({ queryKey: ["evidence", "inventory", rosterKey, contextKey] }); setNotice("Expected roster saved as a new immutable revision."); } })} /></section>}
    {attachment && <section className="evidence-panel" aria-label="Import external reports"><div className="evidence-section-heading"><h2>Import report files</h2><p>Up to 32 files · 2 MiB each · 8 MiB total. No server paths or URLs.</p></div><Field label="Report files"><input type="file" multiple accept=".xml,.json,.jsonl,application/xml,application/json" disabled={blocked || !capabilities.data || !!operationKey} onChange={event => { const selected = Array.from(event.target.files ?? []); try { if (!capabilities.data) throw new Error("Report capabilities are still loading."); checkEvidenceFiles(selected, capabilities.data); setFiles(selected.map((file, index) => ({ file, sourceId: `report-${index + 1}`, shardId: "", dialect: file.name.endsWith(".jsonl") ? "dsse-envelope-jsonl/v1" : file.name.endsWith(".json") ? "in-toto-statement/v1" : "junit-xml/v1" }))); setError(""); } catch (cause) { setFiles([]); setError(cause instanceof Error ? cause.message : "Could not select reports."); } event.target.value = ""; }} /></Field>
      {!files.length && <p className="evidence-empty">Choose local files, review each format and source identity, then import. Reports with unsupported or malformed contents remain unknown.</p>}
      {files.map((draft, index) => <fieldset className="evidence-file" key={index}><legend>Selected report {index + 1}</legend><p className="evidence-filename">{draft.file.name} <span className="evidence-meta">· {draft.file.size.toLocaleString()} bytes</span></p><div className="evidence-grid"><Field label={`Source ID ${index + 1}`}><Input maxLength={128} value={draft.sourceId} disabled={blocked || !!operationKey} onChange={event => setFiles(files.map((item, at) => at === index ? { ...item, sourceId: event.target.value } : item))} /></Field><Field label={`Report format ${index + 1}`}><Select value={draft.dialect} disabled={blocked || !!operationKey} onChange={event => setFiles(files.map((item, at) => at === index ? { ...item, dialect: event.target.value as EvidenceFileDraft["dialect"] } : item))}>{capabilities.data?.dialects.map(dialect => <option key={dialect} value={dialect}>{formats[dialect]}</option>)}</Select></Field><Field label={`Shard claim ${index + 1}`} hint="Optional; match a declared expected shard."><Input aria-label={`Shard claim ${index + 1}`} maxLength={128} value={draft.shardId} disabled={blocked || !!operationKey} onChange={event => setFiles(files.map((item, at) => at === index ? { ...item, shardId: event.target.value } : item))} /></Field></div></fieldset>)}
      <label className="evidence-checkbox"><input type="checkbox" checked={useRoster} disabled={blocked || !currentInventory || !!operationKey} onChange={event => setUseRoster(event.target.checked)} />Use the current authorized inventory{currentInventory ? ` revision ${currentInventory.revision}` : " (none declared)"}</label><label className="evidence-checkbox"><input type="checkbox" checked={retainRaw} disabled={blocked || !!operationKey} onChange={event => setRetainRaw(event.target.checked)} />Retain raw bytes for separate download and reparse</label><p className="evidence-meta">Default retention keeps normalized observations only. Raw files can contain private data; raw export uses a separate action.</p>
      <div className="evidence-actions"><Button className="evidence-primary" disabled={blocked || !files.length || !capabilities.data || !!operationKey || useRoster && rosterTooLate} onClick={() => void perform(importFiles)}>{acquiring ? "Preparing and uploading…" : "Import reports"}</Button>{acquiring && <Button variant="outline" onClick={() => void cancelAcquisition()}>Cancel upload</Button>}{operationKey && <Button variant="outline" disabled={busy || !attachmentAuthorized} onClick={() => void perform(async key => { const receipt = await evidenceApi.recover(operationKey); if (current.current === key) { patch({ evidenceJob: receipt.job.id }); setNotice("Recovered the original durable operation."); } })}>Recover operation</Button>}{operationKey && attachmentAuthorized && !busy && !active && <Button variant="ghost" onClick={() => { patch({ evidenceOperation: null, evidenceJob: null }); setRetainRaw(false); setError(""); setNotice("Ready for a distinct new operation."); }}>Start new operation</Button>}</div>
    </section>}
    {job && <section className="evidence-panel evidence-job" aria-label="Evidence operation"><div className="evidence-row"><div><h2>Import operation</h2><p role="status">{job.status}{job.failureCode ? ` · ${job.failureCode.split("_").join(" ")}` : ""}</p></div>{active && <Button variant="outline" disabled={busy} onClick={() => void perform(async key => { await evidenceApi.cancel(job.id); if (current.current === key) { await client.invalidateQueries({ queryKey: ["evidence", "job", contextKey] }); setNotice("Cancellation requested. Cancelled operations cannot publish later."); } })}>Cancel operation</Button>}</div><p className="evidence-meta">{job.id}. {active ? "Declared source metadata is not an executed-test result." : job.status === "completed" ? "The immutable revision is now available below." : "This operation did not publish a report. Its terminal state remains durable."}</p>{status.data?.timings && <details><summary>Operation measurements</summary><p className="evidence-meta evidence-details">{status.data.timings.availability === "unavailable" ? "Measurements are unavailable after daemon restart." : `Total wall time ${status.data.timings.totalOperationWallMs ?? "unavailable"} ms; worker lifetime ${status.data.timings.workerLifetimeWallMs ?? "unavailable"} ms. Worker lifetime includes process startup and transfer; it is not parse duration.`} CPU and RSS are unavailable.</p></details>}</section>}
    {report.isLoading && setId && <p role="status">Loading the selected immutable report…</p>}
    {view && <><EvidenceReport view={view} /><CompletionEvidence key={JSON.stringify([authorityKey, view.revision.id, view.revision.revision, view.sources.map(source => [source.sourceId, source.normalizedAvailable])])} view={view} draft={completionDraft} onDraft={holdCompletion} onRefusal={message => advanceAuthority(message)} /><section className="evidence-panel" aria-label="Evidence export and privacy"><h2>Export and privacy</h2><p className="evidence-meta">Minimized exports retain source identities, coverage and unverified status. Leaf names, leaf files, details and raw contents are omitted.</p><div className="evidence-actions">{(["json", "junit", "text"] as const).map(format => <Button variant="outline" key={format} disabled={busy} onClick={() => void perform(async key => { const blob = await evidenceApi.export(setId, view.revision.revision, format); if (current.current === key) download(blob, `runphantom-evidence-r${view.revision.revision}.${format === "junit" ? "xml" : format === "text" ? "txt" : "json"}`); })}>Export {format === "junit" ? "JUnit" : format === "text" ? "text" : "JSON"}</Button>)}<Button variant="outline" disabled={busy} onClick={() => void perform(async key => { const blob = await evidenceApi.export(setId, view.revision.revision, "text"); const text = await blob.text(); if (current.current !== key) return; await navigator.clipboard.writeText(text); if (current.current === key) setNotice("Minimized evidence summary copied."); })}>Copy minimized summary</Button></div>
      <div className="evidence-actions"><Button variant="outline" disabled={busy || active || view.sources.some(source => !source.rawAvailable)} onClick={() => void perform(async key => { const receipt = await evidenceApi.reparse(setId, view.revision.revision, crypto.randomUUID()); if (current.current === key) { follow({ evidenceJob: receipt.job.id, evidenceOperation: null, evidenceRevision: null }); setNotice("Reparse started with retained bytes and the current reader. The prior revision stays unchanged."); } })}>Reparse retained bytes</Button><Button variant="outline" disabled={busy || active || !view.sources.some(source => source.rawAvailable)} onClick={() => setConfirm("raw")}>Remove raw bytes</Button><Button variant="outline" disabled={busy || active || !view.sources.some(source => source.normalizedAvailable)} onClick={() => setConfirm("normalized")}>Remove normalized content</Button></div>
      {confirm && <div role="alertdialog" aria-label="Confirm retention removal" className="evidence-confirm" onKeyDown={event => { if (event.key === "Escape" && !busy) setConfirm(null); }}><p>Remove {confirm === "raw" ? "raw bytes" : "normalized content"} from revision {view.revision.revision}? {confirm === "raw" ? "Reparse and raw download will be unavailable for this revision." : "Detailed leaves will be unavailable; immutable observation summaries remain."}</p><div className="evidence-actions"><Button autoFocus variant="outline" onClick={() => setConfirm(null)}>Keep content</Button><Button disabled={busy} onClick={() => void perform(async key => { await evidenceApi.remove(setId, view.revision.revision, confirm); if (current.current === key) { setConfirm(null); await client.invalidateQueries({ queryKey: ["evidence", "set", contextKey] }); setNotice(`${confirm === "raw" ? "Raw bytes" : "Normalized content"} removed from the selected revision.`); } })}>Confirm remove {confirm === "raw" ? "raw bytes" : "normalized content"}</Button></div></div>}
      <details><summary>Separate raw download</summary><div className="evidence-details"><p>Raw reports can contain private data that is absent from minimized exports. Download only a deliberately selected retained source.</p><div className="evidence-grid"><Field label="Raw report source"><Select value={rawSource} disabled={busy} onChange={event => setRawSource(event.target.value)}><option value="">Choose a retained source</option>{view.sources.filter(source => source.rawAvailable).map(source => <option value={source.sourceId} key={source.sourceId}>{source.sourceId}</option>)}</Select></Field><Button variant="outline" disabled={busy || !view.sources.some(source => source.sourceId === rawSource && source.rawAvailable)} onClick={() => void perform(async key => { const blob = await evidenceApi.raw(setId, view.revision.revision, rawSource); if (current.current === key) download(blob, "runphantom-raw-evidence.bin"); })}>Download raw report</Button></div></div></details>
    </section></>}
  </div>;
}
