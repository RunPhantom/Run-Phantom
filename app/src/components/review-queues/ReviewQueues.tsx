import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import * as Dialog from "@radix-ui/react-dialog";
import { Plus } from "lucide-react";
import { Dialog as UiDialog, DialogContent } from "../ui/dialog";
import { PageHeader } from "../ui/typography";
import { useQuery } from "@tanstack/react-query";
import { listRunsPage } from "../../api/runs";
import { useRegisterShortcuts } from "../../shell/commands";
import { ago, plural, runDisplayName, runStatus } from "../../utils/helpers";
import { useReturnFocus } from "../../hooks/use-return-focus";
import { useReturnFocus as useDialogFocus } from "../ui/confirm-dialog";
import { SourcePicker } from "./SourcePicker";
import { FailurePicker } from "./FailurePicker";
import type { FailureCandidate } from "./failure-sources";
import { LinkedRunReview } from "./LinkedRunReview";
import { ReviewIntake } from "./ReviewIntake";
import { passFailField } from "./pass-fail";
import { Button } from "../ui/button";
import { Input, Select } from "../ui/input";
import { Field } from "./fields";
import { evaluationsApi, type Dataset } from "../../api/evaluations";
import { createDatasetOnce } from "../evaluations/case-save";
import { reviewQueuesApi as api, ReviewRequestError, type ReviewQueue, type ReviewCounts, type ReviewItem, type ReviewDraft, type ReviewSchema, type PromotionReceipt, type ReviewPage } from "./client";
import { ReviewDrafts, allowsReviewShortcut, targetProblem, type TargetProblem } from "./drafts";
import { ReviewTargetEditor, reviewTextarea } from "./ReviewTargetEditor";
import { useRunDetail } from "../../hooks/use-runs";
import { runPath, traceSpanPath } from "../../utils/navigation";
import { failureSentence } from "../run-detail/trace-model";
import { QueueSchemaEditor, defaultQueueSchema } from "./QueueSchemaEditor";
import type { ReviewCursor, PromotionRequest } from "../../../../src/review-queues/protocol";
const panel = "rp-fade-rise min-w-0 rounded-lg border border-rp-line bg-rp-surface p-5 sm:p-6";
const heading = "font-display text-lg font-semibold leading-6 tracking-[-0.025em] text-rp-ink";
const evidenceLabel = "rp-eyebrow mt-5";
const evidenceWell = "mt-2 overflow-auto whitespace-pre-wrap break-words rounded-sm border border-rp-line-muted bg-rp-canvas-blue px-4 py-3 font-mono text-xs leading-5 text-rp-ink";
const alertBox = "rp-fade-rise rounded-md border border-rp-danger-border bg-rp-danger-soft px-4 py-3 text-[13px] leading-5 text-rp-danger";
const NEW_DATASET = "new", MAX_DATASET_NAME = 128;
const errorText = (error: unknown) => error instanceof Error ? error.message : "Local review request failed";
type Confirmation = { title: string; description: string; action: () => Promise<void> };
function ConfirmationDialog({ value, close }: { value: Confirmation | null; close: () => void }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), focus = useDialogFocus();
  return <Dialog.Root open={!!value} onOpenChange={open => { if (!open && !busy) { close(); setError(""); } }}>
    <Dialog.Portal>
    <Dialog.Overlay className="fixed inset-0 z-50 bg-[rgb(14_18_27/0.32)] data-[state=open]:animate-in data-[state=open]:fade-in-0 motion-reduce:animate-none" />
    <Dialog.Content className="fixed left-1/2 top-1/2 z-50 w-[calc(100%-32px)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-xl border border-rp-line bg-rp-surface p-6 shadow-e4 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-[0.98] motion-reduce:animate-none" onOpenAutoFocus={focus.capture} onCloseAutoFocus={focus.restore}>
    <Dialog.Title className="font-display text-[17px] font-semibold leading-6 tracking-[-0.02em] text-rp-ink">{value?.title}</Dialog.Title>
    <Dialog.Description className="mt-3 text-sm leading-6 text-rp-ink-muted">{value?.description}</Dialog.Description>{error && <p role="alert" className="mt-3 text-sm text-rp-danger">{error}</p>}<div className="mt-6 flex flex-wrap justify-end gap-2">
    <Button variant="outline" className="min-h-10" disabled={busy} onClick={() => { close(); setError(""); }}>Cancel</Button>
    <Button variant="destructive" className="min-h-10" disabled={busy} onClick={async () => { if (!value) return; setBusy(true); try { await value.action(); close(); setError(""); } catch (failure) { setError(errorText(failure)); } finally { setBusy(false); } }}>{busy ? "Working…" : "Confirm"}</Button>
    </div>
    </Dialog.Content>
    </Dialog.Portal>
    </Dialog.Root>;
}

export function ReviewQueues({ initialQueueId = "", initialItemId = "", linkedRunId = "", onRetainedChange }: { initialQueueId?: string; initialItemId?: string; linkedRunId?: string; onRetainedChange?: (value: PendingWork) => void }) {
  const [queues, setQueues] = useState<Array<ReviewQueue & { counts: ReviewCounts }> | null>(null), [selected, setSelected] = useState(initialQueueId), [name, setName] = useState("");
  const [schema, setSchema] = useState<ReviewSchema>(defaultQueueSchema), [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const dirty = useRef(0), [workspaceBusy, setWorkspaceBusy] = useState(false), [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [creating, setCreating] = useState(false), createReason = useId(), createFocus = useReturnFocus();
  const openCreate = () => { setError(""); createFocus.remember(); setCreating(true); };
  const refresh = useCallback(async () => { const values = await api.queues(); setQueues(values); }, []);
  useEffect(() => { let active = true; api.queues().then(values => { if (active) setQueues(values); }).catch(failure => { if (active) setError(errorText(failure)); }).finally(() => { if (active) setLoading(false); }); return () => { active = false; }; }, []);
  const queue = queues?.find(value => value.id === selected), [started, setStarted] = useState({ queueId: "", itemId: "" }), startedItemId = queue?.id === started.queueId ? started.itemId : "";
  const reportDirty = useCallback((count: number, inFlight: number, adding: boolean, notAdded: number) => { dirty.current = count; onRetainedChange?.({ retained: count, inFlight, adding, notAdded }); }, [onRetainedChange]);
  const selectQueue = (id: string) => { if (workspaceBusy || dirty.current) { setError("You have unsaved drafts. Save, retry or discard them before switching queues."); return; } setError(""); setSelected(id); };
  const createBlocker = workspaceBusy || dirty.current ? "Save or discard your drafts first." : !name.trim() ? "Name the queue to create it." : null;
  const empty = queues?.length === 0 && !error;
  const openQueue = (id: string) => { selectQueue(id); };
  return <div className="mx-auto w-full max-w-[1440px] space-y-5 rp-page text-rp-ink">
    <PageHeader eyebrow="Review queues" title="Review queues" description={empty ? "Read what an agent answered, write down what it should have said, and add the approved answers to a dataset." : undefined} actions={<>
      <Button variant="outline" disabled={loading || busy || workspaceBusy} onClick={() => { setError(""); void refresh().catch(failure => setError(errorText(failure))); }}>Refresh</Button>
      {!empty && <Button disabled={loading} onClick={openCreate}><Plus aria-hidden="true" />New queue</Button>}
    </>} />
    {error && <p role="alert" className={alertBox}>{error}</p>}
    {linkedRunId && !queue && queues && !error && <LinkedRunReview runId={linkedRunId} queues={queues} className={`${panel} max-w-[760px]`} headingClassName={heading} onStarted={async item => { await refresh(); setStarted({ queueId: item.queueId, itemId: item.id }); setSelected(item.queueId); }} />}
    {loading ? <p className="text-sm" role="status">Loading queues…</p>
      : empty ? !linkedRunId && <ReviewQueuesEmptyState onCreate={openCreate} />
        : queues && <section className={panel} aria-labelledby="review-queue-list-title">
          <div className="flex flex-wrap items-baseline justify-between gap-2"><h2 id="review-queue-list-title" className={heading}>Queues</h2><span className="font-mono text-12 text-rp-ink-muted">{plural(queues.length, "queue")} · {plural(queues.reduce((sum, value) => sum + value.counts.draft, 0), "item")} to review</span></div>
          <QueueTable queues={queues} selected={selected} disabled={workspaceBusy} onOpen={openQueue} />
          {selected && !queue && <p className="mt-3 text-sm" role="alert">This queue is unavailable or was deleted. Refresh queues to continue.</p>}
        </section>}
    {queue && <QueueWorkspace key={queue.id} queue={queue} linkedRunId={started.itemId ? "" : linkedRunId} initialItemId={startedItemId || (queue.id === initialQueueId ? initialItemId : "")} showItem={!!startedItemId} onDirty={reportDirty} onBusy={setWorkspaceBusy} onChanged={refresh} onConfirm={setConfirmation} />}
    {queue && <details className={`${panel} group`} aria-label="Review retention">
      <summary className="rp-disclosure cursor-pointer text-[13px] font-medium text-rp-ink">Storage and deletion</summary>
      <div className="mt-3 space-y-3">
        <p className="text-[13px] leading-5 text-rp-ink-muted">Queues, the captured runs in them and your drafts are stored on this machine until you delete them. Limits: 100 queues, 10,000 items in a queue, 50,000 items in total and 256 MiB of content; past a limit nothing new is added and nothing old is removed. Deleting a run removes its queue items. Datasets you already added items to keep them.</p>
        <Button variant="destructive-outline" className="min-h-10" disabled={workspaceBusy} onClick={() => setConfirmation({ title: "Delete this review queue?", description: "The queue, its drafts, the captured runs in it and its history of additions will be deleted. Datasets keep the cases already added to them.", action: async () => { if (workspaceBusy || dirty.current) throw new Error("Save or discard your unsaved drafts before deleting this queue."); await api.deleteQueue(queue.id); setSelected(""); await refresh(); } })}>Delete queue</Button>
      </div>
    </details>}
    <ConfirmationDialog value={confirmation} close={() => setConfirmation(null)} />
    <UiDialog open={creating} onOpenChange={open => { if (!busy) setCreating(open); }}>
      <DialogContent title="New review queue" description="A queue collects agent answers for you to check one by one. Each field below becomes part of a test case when you add approved items to a dataset." className="max-w-xl" onCloseAutoFocus={createFocus.onCloseAutoFocus}>
        <form className="mt-5 space-y-4" onSubmit={async event => { event.preventDefault(); if (createBlocker) { setError(createBlocker); return; } setBusy(true); setError(""); try { const made = await api.create(name, schema); await refresh(); setSelected(made.id); setName(""); setCreating(false); } catch (failure) { setError(errorText(failure)); } finally { setBusy(false); } }}>
          <Field label="New queue name">
            <Input className="min-h-10" maxLength={128} value={name} onChange={event => setName(event.target.value)} placeholder="Refund answers to check" />
          </Field>
          <QueueSchemaEditor schema={schema} onChange={setSchema} />
          {error && <p role="alert" className="text-[13px] text-rp-danger">{error}</p>}
          <div className="space-y-2"><Button className="min-h-10" disabled={busy || !!createBlocker} aria-describedby={createBlocker ? createReason : undefined}>Create queue</Button>{createBlocker && <p id={createReason} className="text-12 text-rp-ink-muted">{createBlocker}</p>}</div>
        </form>
      </DialogContent>
    </UiDialog>
  </div>;
}

function queueSummary(counts: ReviewCounts) {
  return `${plural(counts.total, "item")} · ${counts.draft} to review · ${counts.approved} approved · ${counts.promoted} added to a dataset`;
}

function QueueTable({ queues, selected, disabled, onOpen }: { queues: Array<ReviewQueue & { counts: ReviewCounts }>; selected: string; disabled: boolean; onOpen: (id: string) => void }) {
  return <div className="mt-3 max-h-[320px] overflow-auto rounded-md border border-rp-line" role="region" aria-label="Queue list" tabIndex={0}>
    <table className="w-full table-fixed border-collapse text-[13px] lg:min-w-[560px] lg:table-auto">
      <caption className="sr-only">Review queues with how many items wait for review, are approved and were added to a dataset.</caption>
      <thead className="sticky top-0 hidden bg-rp-canvas-grey lg:table-header-group"><tr className="text-left">{["Queue", "Items", "To review", "Approved", "Added to a dataset", "Created"].map((label, index) => <th key={label} scope="col" className={`border-b border-rp-line px-3.5 py-2 font-mono text-11 font-medium uppercase tracking-[0.08em] text-rp-ink-muted ${index > 0 && index < 5 ? "text-right" : ""}`}>{label}</th>)}</tr></thead>
      <tbody>{queues.map(value => <tr key={value.id} data-selected={selected === value.id} className="[&>td]:hidden lg:[&>td]:table-cell border-t border-rp-line-muted first:border-t-0 hover:bg-rp-row-hover data-[selected=true]:bg-rp-wash data-[selected=true]:shadow-[inset_2px_0_0_var(--rp-blue)]">
        <th scope="row" className="px-3.5 py-2 text-left font-medium">
          <div className="flex items-center justify-between gap-2">
            <button type="button" disabled={disabled} aria-pressed={selected === value.id} aria-label={`Open queue ${value.name}`}
              className="min-h-10 min-w-0 max-w-[40ch] truncate rounded-control text-left font-semibold text-rp-blue underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--rp-focus)] disabled:text-rp-ink-muted lg:min-h-0"
              onClick={() => onOpen(value.id)}>{value.name}</button>
            <span className="shrink-0 text-xs font-normal text-rp-ink-muted lg:hidden"><span className="sr-only">Created </span>{ago(value.createdAt)}</span>
          </div>
          <p className="mb-1 text-xs font-normal leading-5 text-rp-ink-muted lg:hidden">{queueSummary(value.counts)}</p>
        </th>
        <td className="px-3.5 py-2 text-right font-mono text-12 tabular-nums">{value.counts.total}</td>
        <td className={`px-3.5 py-2 text-right font-mono text-12 tabular-nums ${value.counts.draft ? "font-semibold text-rp-ink" : "text-rp-ink-muted"}`}>{value.counts.draft}</td>
        <td className="px-3.5 py-2 text-right font-mono text-12 tabular-nums">{value.counts.approved}</td>
        <td className="px-3.5 py-2 text-right font-mono text-12 tabular-nums">{value.counts.promoted}</td>
        <td className="whitespace-nowrap px-3.5 py-2 font-mono text-12 text-rp-ink-muted">{ago(value.createdAt)}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export interface PendingWork { retained: number; inFlight: number; adding: boolean; /** Runs that the last addition could not store, while the page still says which. */ notAdded: number }
const FAILURES_SHOWN = 4;
/** The page of the list that was open, kept with the address so that Back returns to it. */
interface Place { queueId: string; cursor: ReviewCursor; history: ReviewCursor[] }
const placeOf = (queueId: string): Place | null => { const place = (window.history.state as { reviewPlace?: Place } | null)?.reviewPlace; return place?.queueId === queueId ? place : null; };
const NO_ITEMS: ReviewPage["items"] = [];

function ReviewQueuesEmptyState({ onCreate }: { onCreate: () => void }) {
  const failures = useQuery({ queryKey: ["runs", "review-suggestions"], queryFn: ({ signal }) => listRunsPage({ status: "failed,completed_with_errors", limit: String(FAILURES_SHOWN) }, signal), retry: false });
  const runs = failures.data?.runs ?? [];
  return <section aria-labelledby="review-queues-get-started" className={`${panel} max-w-[760px]`} data-review-queues-empty>
    <h2 id="review-queues-get-started" className={heading}>Nothing to review yet</h2>
    <p className="rp-type-prose mt-2 text-rp-ink-muted">Create a queue, add captured runs to it and write the answer you expected for each. The ones you approve become cases in a dataset.</p>
    <div className="mt-4"><Button onClick={onCreate}><Plus aria-hidden="true" />Create a review queue</Button></div>
    {runs.length > 0 && <div className="mt-6 border-t border-rp-line-muted pt-4">
      <h3 className="text-[13px] font-medium text-rp-ink">Recent failures you could start with</h3>
      <ul className="mt-1 divide-y divide-rp-line-muted">
        {runs.map(run => <li key={run.id} className="flex items-center gap-3 py-1.5 text-[13px]">
          <span className="min-w-0 flex-1">
            <span className="block truncate text-rp-ink">{run.input_preview ?? "No input captured"}</span>
            <span className="block truncate text-12 text-rp-ink-muted">{runDisplayName(run)} · {runStatus(run).label} · {ago(run.started_at)}</span>
          </span>
          <Link className="inline-flex min-h-10 shrink-0 items-center font-medium text-rp-blue underline-offset-4 hover:underline" aria-label={`Review ${runDisplayName(run)}: ${run.input_preview ?? run.id}`} to={`/review-queues?runId=${encodeURIComponent(run.id)}`}>Review</Link>
        </li>)}
      </ul>
    </div>}
  </section>;
}

/** The words of the run page. Nothing is shown for a run without a failed step. */
function FailedStep({ runId, onOpen }: { runId: string; onOpen: () => void }) {
  const run = useRunDetail(runId).data, failure = run && failureSentence(run.spans, runStatus(run.run).status === "failed" ? "failed" : "other");
  return failure && <p className="mt-3 break-words text-[13px] leading-5 text-rp-ink">{failure.text} <Link className="font-medium text-rp-blue underline underline-offset-4" to={traceSpanPath("/runs", runId, failure.spanId)} onClick={onOpen}>Open this step</Link></p>;
}

function QueueWorkspace({ queue, linkedRunId, initialItemId, showItem, onDirty, onBusy, onChanged, onConfirm }: { queue: ReviewQueue; linkedRunId: string; initialItemId: string; /** The item was asked for, so the page goes to it. */ showItem: boolean; onDirty: (count: number, inFlight: number, adding: boolean, notAdded: number) => void; onBusy: (value: boolean) => void; onChanged: () => Promise<void>; onConfirm: (value: Confirmation) => void }) {
  const [pages, setPages] = useState<Array<{ cursor: ReviewCursor; data: ReviewPage }>>([]), [cursor, setCursor] = useState<ReviewCursor>(() => placeOf(queue.id)?.cursor ?? { limit: 50 });
  const [history, setHistory] = useState<ReviewCursor[]>(() => placeOf(queue.id)?.history ?? []), [windowItems, setWindow] = useState<ReviewItem[]>([]), [centerId, setCenter] = useState(initialItemId);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState(""), [refreshTick, setRefreshTick] = useState(0);
  const [datasets, setDatasets] = useState<Dataset[]>([]), [datasetId, setDataset] = useState(""), [selection, setSelection] = useState<Map<string, number>>(new Map()), [receipt, setReceipt] = useState<PromotionReceipt | null>(null);
  const pendingPromotion = useRef<PromotionRequest | null>(null), windowRequest = useRef(0), [, forceRender] = useState(0);
  /** Runs are being added. Set before `busy` is reported. */
  const adding = useRef(false), notAdded = useRef(0);
  const itemHead = useRef<HTMLParagraphElement>(null), shown = useRef(!showItem);
  const [datasetsLoaded, setDatasetsLoaded] = useState(false), [newDataset, setNewDataset] = useState<string | null>(null), unansweredDataset = useRef<ReadonlySet<string> | null>(null);
  const drafts = useRef<ReviewDrafts | null>(null);
  if (!drafts.current) drafts.current = new ReviewDrafts(api, 600, stored => { setWindow(prior => prior.map(item => item.id === stored.id ? stored : item)); setRefreshTick(tick => tick + 1); });
  const state = drafts.current;
  useEffect(() => { onBusy(busy); return () => onBusy(false); }, [busy, onBusy]);
  useEffect(() => { const report = () => { forceRender(tick => tick + 1); onDirty(state.dirtyCount, Math.max(busy ? 1 : 0, [...state.entries.values()].filter(value => value.busy || value.approving).length), busy && adding.current, notAdded.current); }; report(); return state.subscribe(report); }, [state, onDirty, busy]);
  useEffect(() => { const unload = (event: BeforeUnloadEvent) => { if (state.dirtyCount || adding.current) { event.preventDefault(); event.returnValue = ""; } }; window.addEventListener("beforeunload", unload); return () => { window.removeEventListener("beforeunload", unload); state.dispose(); onDirty(0, 0, false, 0); }; }, [state, onDirty]);
  useEffect(() => { let active = true; setLoading(true); api.page(queue.id, cursor).then(data => { if (!active) return; setPages(prior => [...prior.filter(page => JSON.stringify(page.cursor) !== JSON.stringify(cursor)), { cursor, data }].slice(-2)); }).catch(failure => { if (active) setError(errorText(failure)); }).finally(() => { if (active) setLoading(false); }); return () => { active = false; }; }, [queue.id, cursor, refreshTick]);
  useEffect(() => {
    let active = true;
    evaluationsApi.datasets().then(available => { if (!active) return; setDatasets(available.slice(0, 50)); setDatasetsLoaded(true); if (!available.length) setDataset(NEW_DATASET); })
      .catch(failure => { if (active) setError(errorText(failure)); });
    return () => { active = false; };
  }, []);
  const loadWindow = useCallback(async (id: string) => {
    const token = ++windowRequest.current; setCenter(id); setNotice("");
    try {
      const values = await api.window(queue.id, id); if (token !== windowRequest.current) return;
      values.forEach(item => state.hydrate(item)); setWindow(values); setCenter(id); return values.find(item => item.id === id);
    } catch (failure) {
      if (token === windowRequest.current && failure instanceof ReviewRequestError && failure.status === 404) { setWindow([]); setCenter(""); setRefreshTick(tick => tick + 1); }
      throw failure;
    }
  }, [queue.id, state]);
  useEffect(() => { if (initialItemId) void loadWindow(initialItemId).catch(failure => setError(errorText(failure))); }, [initialItemId, loadWindow]);
  const page = pages.find(value => JSON.stringify(value.cursor) === JSON.stringify(cursor))?.data;
  // The page is known before an item's neighbours have loaded, so quick steps are not lost.
  const pageItems = page?.items ?? NO_ITEMS;
  const item = windowItems.find(value => value.id === centerId), pending = item ? state.entries.get(item.id) : undefined, draft = pending?.draft ?? item?.draft;
  useEffect(() => { if (shown.current || !item) return; shown.current = true; itemHead.current?.scrollIntoView({ block: "start" }); itemHead.current?.focus({ preventScroll: true }); }, [item]);
  const datasetName = newDataset ?? `${item?.source.runName ?? queue.name} cases`.slice(0, MAX_DATASET_NAME);
  const [refusals, setRefusals] = useState(0);
  const perform = useCallback(async (action: () => Promise<void>) => { notAdded.current = 0; setBusy(true); setError(""); setNotice(""); try { await action(); } catch (failure) { setError(errorText(failure)); setRefusals(count => count + 1); } finally { setBusy(false); } }, []);
  useEffect(() => { if (!refusals) return; const message = document.querySelector<HTMLElement>("[data-refusal]"); message?.scrollIntoView({ block: "center" }); message?.focus({ preventScroll: true }); }, [refusals]);
  const [problem, setProblem] = useState<TargetProblem | null>(null);
  useEffect(() => setProblem(null), [centerId]);
  const approve = useCallback(async () => { if (!item || !draft) return; const missing = targetProblem(queue.schema, draft); setProblem(missing); if (missing) { setError(""); return; } await perform(async () => { const result = await state.approve(item); setWindow(prior => prior.map(value => value.id === result.id ? result : value)); setSelection(prior => new Map(prior).set(result.id, result.revision)); setRefreshTick(tick => tick + 1); await onChanged(); setNotice("Approved. Select approved items below to add them to a dataset."); }); }, [item, draft, queue.schema, state, perform, onChanged]);
  const turnPage = useCallback((direction: -1 | 1) => {
    if (direction < 0 && history.length) { setCursor(history[history.length - 1]!); setHistory(prior => prior.slice(0, -1)); }
    else if (direction > 0 && page?.nextCursor) { setHistory(prior => [...prior, cursor].slice(-20)); setCursor({ limit: 50, ...page.nextCursor }); }
  }, [history, page, cursor]);
  const step = useCallback(async (direction: -1 | 1) => { if (!page) return; const beside = (items: readonly { id: string }[]) => { const index = items.findIndex(value => value.id === centerId); return index < 0 ? undefined : items[index + direction]; }; const onPage = beside(pageItems), next = onPage ?? beside(windowItems); if (!next) return;
    if (!onPage && pageItems.some(value => value.id === centerId)) turnPage(direction);
    await loadWindow(next.id); }, [page, pageItems, windowItems, centerId, loadWindow, turnPage]);
  useEffect(() => { const shortcut = (event: KeyboardEvent) => {
    // Approving also works from the fields that are not typed in and from any button that was used last, but never from another item
    // in the list or from the drafts that wait to be discarded.
    const inUse = event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.defaultPrevented && event.target instanceof Element
      && !!event.target.matches('[data-review-draft] :is(select, input[type="checkbox"]), button:not([data-review-item], [aria-label="Unsaved drafts"] *), [data-review-item][aria-current="true"]')
      && !document.querySelector('[role="dialog"], [role="alertdialog"]');
    if (!(allowsReviewShortcut(event) || inUse) || busy) return; if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); void step(event.key === "ArrowLeft" ? -1 : 1).catch(failure => setError(errorText(failure))); } else if (event.key === "Enter" && item?.state === "draft" && !pending?.conflict) { event.preventDefault(); void approve(); } }; window.addEventListener("keydown", shortcut); return () => window.removeEventListener("keydown", shortcut); }, [busy, item, pending?.conflict, step, approve]);
  // Focus on the list follows the open item, so the marked item and the focused one are never two.
  useEffect(() => {
    const focused = document.activeElement;
    if (centerId && focused?.matches("[data-review-item]") && !focused.matches('[aria-current="true"]')) document.querySelector<HTMLElement>('[data-review-item][aria-current="true"]')?.focus({ preventScroll: true });
  }, [centerId]);
  const edit = (next: ReviewDraft) => { if (!item) return; notAdded.current = 0; try { state.edit(item, next); setError(""); setNotice(""); setProblem(null); } catch (failure) { setError(errorText(failure)); } };
  const updateSelection = (id: string, revision: number, checked: boolean) => { if (pendingPromotion.current) { setError("Retry adding the selected items to the dataset before changing the selection."); return; } if (checked && !selection.has(id) && selection.size >= 50) { setError("Select up to 50 approved items."); return; } setSelection(prior => { const next = new Map(prior); if (checked) next.set(id, revision); else next.delete(id); return next; }); };
  const choose = async (id: string) => { if (busy) return; notAdded.current = 0; setError(""); try { await loadWindow(id); } catch (failure) { setError(errorText(failure)); } };
  const disabled = busy || !!pending?.approving || item?.state !== "draft";
  const stored = async (firstId?: string) => {
    setRefreshTick(tick => tick + 1);
    if (firstId && !centerId && !windowRequest.current && !state.dirtyCount) await loadWindow(firstId);
    await onChanged();
  };
  const addFailures = (runs: readonly FailureCandidate[]) => perform(async () => {
    adding.current = true;
    notAdded.current = 0;
    // One at a time: a run that was deleted or cannot be stored must not stop the others.
    const added: string[] = [], failed: string[] = [];
    for (const [index, run] of runs.entries()) {
      setNotice(`Adding runs… ${index + 1} of ${runs.length}`);
      try { added.push((await api.insert(queue.id, run.runId, run.outputSpanId)).id); } catch (failure) { failed.push(`${run.title}: ${errorText(failure).replace(/\.$/, "")}.`); }
    }
    const count = new Set(added).size;
    notAdded.current = failed.length;
    setNotice("");
    const problems = failed.length ? [`${plural(failed.length, "run")} could not be added.`, ...failed] : [];
    if (count) {
      // The result of the addition must be said even when the lists cannot be read again.
      await stored(added[0]).catch(failure => { problems.push(`The list could not be read again. ${errorText(failure)}`); });
      setNotice(`${plural(count, "run")} ${count === 1 ? "is" : "are"} now in this queue.`);
    }
    if (problems.length) throw new Error(problems.join("\n"));
  }).finally(() => { adding.current = false; });
  /** Chosen as soon as it exists, so that a failed addition is tried again on the same dataset. */
  const makeDataset = async () => {
    const name = datasetName.trim(), made: Dataset = { id: await createDatasetOnce(name, unansweredDataset), name, latestVersion: 1, caseCount: 0, createdAt: Date.now() };
    setDatasets(prior => [made, ...prior.filter(value => value.id !== made.id)].slice(0, 50)); setDataset(made.id); setNewDataset(null);
    return made;
  };
  const navigate = useNavigate(), verdict = passFailField(queue.schema);
  const nextDraft = () => {
    const items = page?.items ?? [], at = items.findIndex(value => value.id === centerId);
    const next = [...items.slice(at + 1), ...items.slice(0, Math.max(0, at))].find(value => value.state === "draft");
    if (next) void choose(next.id); else {
      const elsewhere = (page?.counts.draft ?? 0) - items.filter(value => value.state === "draft").length;
      setNotice(elsewhere > 0 ? `No other draft on this page. ${plural(elsewhere, "draft")} on other pages.` : "No other draft to review.");
    }
  };
  const rate = (choice: "pass" | "fail") => { if (draft && verdict) edit({ ...draft, target: { ...draft.target, [verdict.key]: verdict[choice] } }); };
  const hasItem = () => !!item && !busy;
  /** Back must return to this item. The address is changed in place, because a navigation would start the page again. */
  const rememberPlace = () => {
    if (!item) return;
    const place: Place = { queueId: queue.id, cursor, history };
    window.history.replaceState({ ...window.history.state, reviewPlace: place }, "", `/review-queues?${new URLSearchParams({ queueId: queue.id, itemId: item.id })}`);
  };
  useRegisterShortcuts([
    { id: "review:next", keys: "j", scope: "Review queue", description: "Next item", when: () => !!centerId && !busy, handler: () => void step(1).catch(failure => setError(errorText(failure))) },
    { id: "review:previous", keys: "k", scope: "Review queue", description: "Previous item", when: () => !!centerId && !busy, handler: () => void step(-1).catch(failure => setError(errorText(failure))) },
    { id: "review:next-draft", keys: "n", scope: "Review queue", description: "Next item without a review", when: () => !busy && !!page?.items.length, handler: nextDraft },
    ...(verdict ? [
      { id: "review:pass", keys: "p", scope: "Review queue", description: `Set ${verdict.label} to ${verdict.pass}`, when: () => hasItem() && !disabled, handler: () => rate("pass") },
      { id: "review:fail", keys: "f", scope: "Review queue", description: `Set ${verdict.label} to ${verdict.fail}`, when: () => hasItem() && !disabled, handler: () => rate("fail") },
    ] : []),
    { id: "review:open-run", keys: "o", scope: "Review queue", description: "Open the captured run", when: hasItem, handler: () => {
      if (!item) return;
      rememberPlace();
      navigate(runPath(item.source.runId));
    } },
    { id: "review:approve", keys: "mod+enter", scope: "Review queue", description: "Approve this item, when no text box is in use" },
  ], [verdict?.key]);
  return <div className="space-y-5">
    <section className={panel} aria-label="Add captured source">
    <h2 className="mb-3 text-14 font-semibold text-rp-ink">Add a run to {queue.name}</h2>
    <SourcePicker busy={busy} linkedRunId={linkedRunId} onAdd={(runId, spanId) => void perform(async () => {
      const inserted = await api.insert(queue.id, runId, spanId);
      await loadWindow(inserted.id);
      setRefreshTick(tick => tick + 1);
      await onChanged();
      setNotice("Added to the queue.");
    })} />
    <ReviewIntake queueId={queue.id} busy={busy} onStored={stored} />
    <FailurePicker busy={busy} onAdd={runs => void addFailures(runs)} />
    </section>
    {error && ![...state.entries.values()].some(value => value.error === error) && <p role="alert" data-refusal tabIndex={-1} className={`${alertBox} max-h-60 overflow-auto whitespace-pre-line outline-none`}>{error}</p>}
    <p role="status" aria-live="polite" className="text-sm text-rp-ink-muted">{state.dirtyCount ? `${state.dirtyCount} unsaved ${state.dirtyCount === 1 ? "draft" : "drafts"} on this page${pending?.busy ? " · saving…" : ""}${notice ? ` · ${notice}` : ""}` : notice || "All changes saved"}</p>
    {!!state.entries.size && <section aria-label="Unsaved drafts" className={`${panel} space-y-3`}>
    <h2 className="text-sm font-semibold">Unsaved drafts</h2>{[...state.entries].map(([id, value]) => <div key={id} className="flex flex-wrap items-center gap-2 text-xs">
    <Button variant="ghost" className="min-h-10" disabled={busy} onClick={() => void choose(id)}>{value.draft.name}</Button>
    <span role={value.error ? "alert" : undefined} data-refusal={value.error && id === centerId || undefined} tabIndex={value.error ? -1 : undefined} className="outline-none">{value.error || (value.busy ? "Saving…" : "Awaiting save")}</span>{value.error && !value.conflict && <Button className="min-h-10" variant="outline" disabled={busy || value.busy} onClick={() => void perform(async () => { await state.retry(id); if (state.entries.get(id)?.error) throw new Error(state.entries.get(id)!.error!); await loadWindow(id); })}>Retry save</Button>}{value.conflict && <Button className="min-h-10" variant="outline" disabled={busy || value.busy} onClick={() => void perform(async () => { const latest = await loadWindow(id); if (!latest) throw new Error("The item was deleted. Discard its unsaved draft to continue."); state.reapply(id,latest); await state.save(id); if (state.entries.get(id)?.error) throw new Error(state.entries.get(id)!.error!); await loadWindow(id); })}>Reapply to latest revision</Button>}<Button className="min-h-10" variant="ghost" disabled={busy || value.busy} onClick={() => onConfirm({ title: "Discard this unsaved draft?", description: "Your unsaved changes will be removed. The last saved version stays.", action: async () => { state.discard(id); await loadWindow(id); } })}>Discard draft</Button>
    </div>)}</section>}
    <div className="grid items-start gap-5 lg:grid-cols-[260px_minmax(0,1fr)]">
      <section aria-label="Queue items" className={panel}>
    <h2 className={heading}>{queue.name}</h2>{page && <p className="mt-2 text-xs leading-5 text-rp-ink-muted">{queueSummary(page.counts)}</p>}{loading && <p role="status" className="mt-4 text-sm">Loading items…</p>}{page && !page.items.length && <p className="mt-4 text-sm text-rp-ink-muted">No items here yet. Add a run above to start reviewing.</p>}<ol className="mt-4 space-y-2">{page?.items.map(row => <li key={row.id} className={`flex items-start gap-2 rounded-md border transition-[background-color,border-color] duration-250 ease-standard ${centerId === row.id ? "border-rp-wash-border bg-rp-wash shadow-[inset_2px_0_0_var(--rp-blue)] [&_.rq-row-name]:text-rp-blue" : "border-rp-line bg-rp-surface hover:border-rp-wash-border hover:bg-rp-row-hover"}`}>
        {row.state === "approved" && <input className="ml-3 mt-4 size-4 accent-rp-blue" type="checkbox" aria-label={`Select ${row.name} to add to a dataset`} checked={selection.has(row.id)} onChange={event => updateSelection(row.id,row.revision,event.target.checked)} />}<button type="button" data-review-item disabled={busy} aria-current={centerId === row.id ? "true" : undefined} className="min-h-10 min-w-0 flex-1 rounded-md p-3 text-left text-[13px]" onClick={() => void choose(row.id)}>
    <span className="rq-row-name block break-words font-semibold">{row.name}</span>
    <span className="mt-1 block text-xs text-rp-ink-muted">{row.state === "approved" ? "Approved" : row.state === "promoted" ? "Added to a dataset" : "Draft"} · revision {row.revision}{state.entries.has(row.id) ? " · unsaved draft" : ""}</span>
    </button>
    </li>)}</ol>
    <div className="mt-4 flex gap-2">
    <Button className="min-h-10" variant="outline" disabled={loading || !history.length} onClick={() => turnPage(-1)}>Previous page</Button>
    <Button className="min-h-10" variant="outline" disabled={loading || !page?.nextCursor} onClick={() => turnPage(1)}>Next page</Button>
    </div>
    </section>
      {!item || !draft ? <section className={`${panel} py-12`}>
    <h2 className={heading}>Choose an item to review</h2>
    <p className="mt-3 text-sm leading-6 text-rp-ink-muted">Pick an item from the list. It opens with the captured input and response next to the fields you fill in.</p>
    </section> : <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
    <p ref={itemHead} tabIndex={-1} className="rp-eyebrow scroll-mt-6 outline-none">Revision {pending?.server.revision ?? item.revision} · {item.state === "draft" ? "Draft" : item.state === "approved" ? "Approved" : "Added to a dataset"}</p>
    <div className="flex gap-2">
    <Button variant="outline" className="min-h-10" disabled={busy || windowItems[0]?.id === centerId} onClick={() => void perform(() => step(-1))}>Previous item</Button>
    <Button variant="outline" className="min-h-10" disabled={busy || windowItems[windowItems.length - 1]?.id === centerId} onClick={() => void perform(() => step(1))}>Next item</Button>
    </div>
    </div>
        <div className="grid min-w-0 items-start gap-4 xl:grid-cols-2">
    <section className={panel} aria-label="Captured run">
    <div className="flex items-center justify-between gap-3"><h2 className={heading}>Captured run</h2><Button asChild variant="outline" size="sm" className="max-md:min-h-11"><Link to={runPath(item.source.runId)} onClick={rememberPlace}>Open run</Link></Button></div>
    <p className="mt-2 break-all text-xs text-rp-ink-muted">{item.source.runName} · <span className="rp-meta">{item.source.runId}</span></p>
    <p className="mt-1 break-all text-xs text-rp-ink-muted">Response <span className="rp-meta">{item.source.resolvedOutputSpanId ?? "unavailable"}</span></p>{(!item.source.complete || item.source.redacted || item.source.truncated) && <p role="status" className="mt-3 rounded-md border border-rp-warning-border bg-rp-warning-soft px-3 py-2 text-xs leading-5 text-rp-warning">Source evidence is incomplete, redacted or truncated. The expected values are the ones you enter.</p>}<FailedStep runId={item.source.runId} onOpen={rememberPlace} /><h3 className={evidenceLabel}>Captured input</h3>
    <pre className={`${evidenceWell} max-h-48`}>{item.source.input ?? "Input unavailable"}</pre>
    <h3 className={evidenceLabel}>Captured response</h3>
    <pre className={`${evidenceWell} max-h-80`}>{item.source.output ?? "Response unavailable"}</pre>{item.source.warnings.length > 0 && <ul className="mt-3 list-inside list-disc text-xs text-rp-ink-muted">{item.source.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}</section>
        <section data-review-draft className={`${panel} space-y-4`} aria-label="Review draft">
    <h2 className={heading}>Your review</h2>
    <p className="text-xs leading-5 text-rp-ink-muted">Approving marks this item ready to add to a dataset. It records your judgment, not an automatic result.</p>
    <Field label="Case name">
    <Input disabled={disabled} maxLength={128} value={draft.name} onChange={event => edit({ ...draft,name:event.target.value })} />
    </Field>
    <ReviewTargetEditor schema={queue.schema} draft={draft} disabled={disabled} problem={problem} onChange={edit} />
    <Field label="Reference input (optional)">
    <textarea disabled={disabled} className={reviewTextarea} maxLength={4096} value={draft.input ?? ""} onChange={event => edit({ ...draft,input:event.target.value || null })} />
    </Field>
    <Field label="Tags" hint="Separate tags with commas, up to 8.">
    <Input disabled={disabled} key={`${item.id}:${pending ? "pending" : item.revision}`} defaultValue={draft.tags.join(", ")} maxLength={1024} onChange={event => edit({ ...draft,tags:event.target.value.split(",").map(value => value.trim()).filter(Boolean) })} />
    </Field>
    <Field label="Review note" hint="Kept in this queue only; it is not added to the dataset.">
    <textarea disabled={disabled} className={reviewTextarea} maxLength={2000} value={draft.note} onChange={event => edit({ ...draft,note:event.target.value })} />
    </Field>
    <div className="flex flex-wrap gap-2">{item.state === "draft" ? <>
    <Button variant="outline" className="min-h-10" disabled={busy || !!pending?.busy || !!pending?.error || !pending} onClick={() => void perform(async () => { await state.save(item.id); if (state.entries.get(item.id)?.error) throw new Error(state.entries.get(item.id)!.error!); })}>Save draft</Button>
    <Button className="min-h-10" disabled={busy || !!pending?.error} onClick={() => void approve()}>Approve</Button>
    </> : item.state === "approved" ? <Button variant="outline" className="min-h-10" disabled={busy} onClick={() => void perform(async () => { const result = await state.reopen(item); setWindow(prior => prior.map(value => value.id === result.id ? result : value)); setSelection(prior => { const next = new Map(prior); next.delete(item.id); return next; }); setRefreshTick(tick => tick + 1); await onChanged(); })}>Reopen review</Button> : <p className="text-xs">This item was added to a dataset, so it can no longer be changed.</p>}<Button variant="ghost" className="min-h-10" disabled={busy || !!pending} onClick={() => { const { id, revision } = item; onConfirm({ title: "Delete this review item?", description: "Its captured run and your review will be deleted. Cases already added to a dataset stay there.", action: async () => { await api.deleteItem(queue.id,id,revision); setWindow([]); setCenter(""); setSelection(prior => { const next = new Map(prior); next.delete(id); return next; }); setRefreshTick(tick => tick + 1); await onChanged(); } }); }}>Delete item</Button>
    </div>
    </section>
    </div>
    </div>}
    </div>
    <section className={`${panel} space-y-4`} aria-label="Dataset promotion">
    <div>
    <h2 className={heading}>Add approved items to a dataset</h2>
    <p className="mt-2 text-sm text-rp-ink-muted">{plural(selection.size, "approved item")} selected. Adding them saves one new revision of the dataset.</p>
    </div>
    <div className="flex flex-wrap items-end gap-3">
    <div className="min-w-0 flex-[1_1_240px]">
    <Field label="Destination dataset">
    <Select className="min-h-10" value={datasetId} disabled={!!pendingPromotion.current || busy} onChange={event => setDataset(event.target.value)}>
    <option value="">Choose a dataset</option>{datasets.map(value => <option key={value.id} value={value.id}>{value.name} · revision {value.latestVersion}</option>)}{datasetsLoaded && <option value={NEW_DATASET}>New dataset…</option>}</Select>
    </Field>
    </div>
    {datasetId === NEW_DATASET && <div className="min-w-0 flex-[1_1_240px]"><Field label="Dataset name"><Input className="min-h-10" value={datasetName} maxLength={MAX_DATASET_NAME} disabled={busy} onChange={event => setNewDataset(event.target.value)} /></Field></div>}
    <Button className="min-h-10" variant="outline" disabled={busy || !!pendingPromotion.current} onClick={() => void perform(async () => { setDatasets((await evaluationsApi.datasets()).slice(0,50)); setDatasetsLoaded(true); })}>Refresh datasets</Button>
    <Button className="min-h-10" disabled={busy || !datasetId || datasetId === NEW_DATASET && !datasetName.trim() || !selection.size || state.dirtyCount > 0} onClick={() => void perform(async () => { const destination = datasetId === NEW_DATASET ? await makeDataset() : datasets.find(value => value.id === datasetId); if (!destination) throw new Error("Destination dataset is unavailable."); const request = pendingPromotion.current ?? { queueId:queue.id,datasetId:destination.id,expectedDatasetVersion:destination.latestVersion,idempotencyKey:crypto.randomUUID(),items:[...selection].map(([itemId,expectedRevision]) => ({ itemId,expectedRevision })) }; pendingPromotion.current = request; let result: PromotionReceipt; try { result = await api.promote(request); } catch (failure) { if (failure instanceof ReviewRequestError && [400,404,409,413].includes(failure.status)) pendingPromotion.current = null; throw failure; } setReceipt(result); pendingPromotion.current = null; setSelection(new Map()); setRefreshTick(tick => tick + 1); if (centerId) await loadWindow(centerId); setDatasets((await evaluationsApi.datasets()).slice(0,50)); await onChanged(); setNotice(`Added ${plural(result.caseIds.length, "case")} to dataset revision ${result.datasetVersion}.`); })}>{pendingPromotion.current ? "Retry adding to dataset" : "Add approved items to dataset"}</Button>
    </div>{pendingPromotion.current && <p className="text-xs" role="status">The request is kept. Retrying it checks whether it went through, without saving another revision.</p>}{receipt && <div className="rp-fade-rise rounded-md border border-rp-success-border bg-rp-success-soft px-4 py-3 text-[13px] text-rp-ink">
    <p>Saved revision {receipt.datasetVersion} · {plural(receipt.caseIds.length, "case")} added</p>
    <p className="rp-meta mt-1 break-all">{receipt.datasetHash}</p>
    <Link className="mt-2 inline-block font-medium text-rp-blue underline-offset-4 transition-colors duration-250 ease-standard hover:text-rp-blue-hover hover:underline" to={`/evaluations/datasets/${encodeURIComponent(receipt.datasetId)}?version=${receipt.datasetVersion}`}>Open saved dataset revision</Link>
    </div>}</section>
  </div>;
}
