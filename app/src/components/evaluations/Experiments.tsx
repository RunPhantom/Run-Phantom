import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePolledQuery } from "../../hooks/use-polled-query";
import { Link } from "react-router-dom";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SegmentedControl } from "../ui/tabs";
import { ApproveBaseline } from "./ApproveBaseline";
import { CopyFixBrief } from "../fix-loop/CopyFixBrief";
import { FixCheckButton } from "../fix-loop/FixCheckButton";
import { CasePanel } from "./CasePanel";
import { CopyGateCommand } from "./GateLine";
import { Outcome, OUTCOME_WORDS } from "./outcome";
import { RegradeDialog } from "./RegradeDialog";
import { isWaiting, ResultsMatrix, rowId, type MatrixView } from "./ResultsMatrix";
import { TagSummary } from "./TagSummary";
import { tagKey } from "../../../../src/evaluations/tag-results";
import { evaluationsApi, type Experiment, type ExperimentSummary, type Status } from "../../api/evaluations";
import { experimentsApi } from "../../api/evaluations-c";
import { ApiError } from "../../api/request";
import { useMounted } from "../../hooks/use-mounted";
import { useRunPhantomConnected } from "../../hooks/use-runphantom-ws";
import { useRegisterShortcuts } from "../../shell/commands";
import { plural } from "../../utils/helpers";
import { JudgeSpendSummary } from "./JudgeCost";
import { resultsCsv } from "./results-csv";
import { ReviewFilters } from "./ReviewFilters";
import { caseAfterReview, judgeAgreement, judgeCalibration, reviewBreakdown, type SamplePercent } from "./review-model";
import { HumanReview } from "./HumanReview";
import { useExperimentReview } from "./drafts";
import { allPromptsPassed, percent, savedRuns } from "./overview-model";
import { caseRows, CHECK_GROUPS, experimentLabels, sortRows, type CheckGroup, type Sort } from "./results-model";
import { isActive, LATE_POLL_MS, useBaselines, useRelease } from "./use-experiments";
import { experimentPath } from "../../pages/evaluations/legacy-path";

export { StartExperiment, startBlocker } from "./StartExperiment";

export function downloadReport(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url; anchor.download = filename; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** ⌘/Ctrl+Enter saves the review from its note, as in other forms. */
export function saveReviewOnEnter(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
  const save = [...event.currentTarget.querySelectorAll("button")].find(button => button.textContent === "Save human review");
  if (save && !save.disabled) { event.preventDefault(); save.click(); }
}

export interface ResultsQuery { caseId: string; check: CheckGroup | ""; status: Status | ""; tag: string; view: MatrixView | "" }
export function readResultsQuery(params: URLSearchParams): ResultsQuery {
  const one = (name: string) => params.getAll(name).length === 1 ? params.get(name)! : "", check = one("check"), status = one("status"), view = one("view");
  return { caseId: one("case"), tag: one("tag"), check: (CHECK_GROUPS as readonly string[]).includes(check) ? check as CheckGroup : "",
    status: Object.hasOwn(OUTCOME_WORDS, status) ? status as Status : "", view: view === "checks" || view === "repeats" || view === "history" ? view : "" };
}

const statusWords = { queued: "queued", running: "running", completed: "finished", cancelled: "stopped" } as const;
const deleted = (error: Error | null) => error instanceof ApiError && error.status === 404;
const FILTERS = [["", "All"], ["fail", "Failed"], ["inconclusive", "Could not check"], ["pass", "Passed"]] as const;

export function ExperimentResults({ experimentId, experiments, query, onQuery, onStarted }: {
  experimentId: string; experiments: ExperimentSummary[]; query: ResultsQuery;
  /** `replace` keeps Back from stepping through every case. */
  onQuery: (patch: Partial<ResultsQuery>, replace?: boolean) => void; onStarted: (experiment: Experiment) => void;
}) {
  const queryClient = useQueryClient(), mounted = useMounted();
  const experiment = usePolledQuery({
    queryKey: ["evaluations", "experiment", experimentId], queryFn: () => evaluationsApi.experiment(experimentId),
    retry: (failures, cause) => failures < 1 && !deleted(cause),
    // Later steps of an agent run take its result back, so a finished one is looked at again.
    refetchInterval: ({ state }) => deleted(state.error) ? false : !state.data || state.error || isActive(state.data.status) ? 1000 : state.data.batch ? LATE_POLL_MS : false,
  });
  const reviews = useQuery({ queryKey: ["evaluations", "reviews", experimentId], queryFn: () => evaluationsApi.reviews(experimentId) });
  const connected = useRunPhantomConnected();
  const wasConnected = useRef(connected);
  useEffect(() => {
    // A workspace clear broadcast while disconnected is never replayed, so ask whether the experiment still exists.
    if (connected && !wasConnected.current) {
      void queryClient.invalidateQueries({ queryKey: ["evaluations", "experiment", experimentId] });
      void queryClient.invalidateQueries({ queryKey: ["evaluations", "reviews", experimentId] });
    }
    wasConnected.current = connected;
  }, [connected, experimentId, queryClient]);
  const data = experiment.data, active = !!data && isActive(data.status);
  const release = useRelease(experimentId, undefined, !!data && !active, false, !!data?.batch);
  const history = useQuery({ queryKey: ["evaluations", "dataset-history", data?.datasetId], queryFn: ({ signal }) => experimentsApi.datasetHistory(data!.datasetId, 8, signal), enabled: !!data && query.view === "history", retry: 1 });
  const approvedBaseline = useBaselines(data?.datasetId ?? "").data?.some(item => item.endedAt === null);
  const ratingField = useRef<HTMLSelectElement>(null);
  const [sample, setSample] = useState<SamplePercent>(20), [filter, setFilter] = useState("All cases"), [search, setSearch] = useState(""), [sort, setSort] = useState<Sort | null>(null);
  // Rows never move by themselves. An experiment that was watched while it ran waits for the reader to ask.
  const [watched, setWatched] = useState(false), [regrade, setRegrade] = useState<"rules" | "unfinished" | null>(null);
  useEffect(() => { if (active) setWatched(true); }, [active]);
  const { caseId: remembered, drafts, selectCase, setDraft, settleDraft, forget } = useExperimentReview(experimentId);
  const gone = deleted(experiment.error);
  useEffect(() => { if (gone) forget(); }, [gone, forget]);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  async function perform(work: () => Promise<void>) { setBusy(true); setError(""); try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not update experiment."); } finally { setBusy(false); } }

  const evidence = release.data?.evidence, passes = evidence?.passes ?? 1;
  const rows = useMemo(() => data ? caseRows(data.results, data.partial?.missing ?? [], evidence) : [], [data, evidence]);
  const summary = data && reviewBreakdown(data.id, data.results, reviews.data ?? [], sample);
  const ready = data?.status === "completed" && !!reviews.data && !reviews.error;
  const group = ready ? summary?.groups.get(filter) : undefined;
  // Forget an emptied group, or it would hide the other cases again the moment one case rejoins it.
  useEffect(() => { if (ready && !group && filter !== "All cases") setFilter("All cases"); }, [ready, group, filter]);
  const needle = search.trim().toLocaleLowerCase(), tag = query.tag.startsWith("tag:") ? tagKey(query.tag.slice(4)) : null;
  const shared = rows.filter(row => (!group || group.has(row.caseId)) && (!needle || row.caseName.toLocaleLowerCase().includes(needle))
    && (!query.tag || (query.tag === "untagged:" ? !!row.tags && !row.tags.some(tagKey) : !!row.tags?.some(item => tagKey(item) === tag))));
  const visible = sortRows(shared.filter(row => !query.status || row.status === query.status), sort, !active && !watched);
  const at = visible.findIndex(row => row.caseId === query.caseId), open = rows.find(row => row.caseId === query.caseId);
  const view: MatrixView = query.view === "repeats" && passes === 1 ? "checks" : query.view || "checks";

  const show = useCallback((caseId: string, check: CheckGroup | "" = "", replace = true) => { selectCase(caseId); onQuery({ caseId, check }, replace); }, [onQuery, selectCase]);
  const close = () => {
    const row = query.caseId;
    onQuery({ caseId: "", check: "" }, true);
    requestAnimationFrame(() => document.getElementById(rowId(row))?.focus());
  };
  const move = (step: 1 | -1) => {
    if (open) { const next = visible[at + step]; if (next) show(next.caseId); return; }
    const focused = visible.findIndex(row => document.activeElement?.id === rowId(row.caseId));
    document.getElementById(rowId(visible[Math.max(0, Math.min(visible.length - 1, focused + step))]?.caseId ?? ""))?.focus();
  };
  const rate = (rating: "pass" | "fail") => { if (open?.result) setDraft(open.caseId, { rating, note: drafts.get(open.caseId)?.note ?? "" }); ratingField.current?.focus({ preventScroll: true }); };
  const runId = open?.result?.runId;
  useRegisterShortcuts([
    { id: "results:next", keys: "j", scope: "Experiment results", description: "Next case", handler: () => move(1) },
    { id: "results:previous", keys: "k", scope: "Experiment results", description: "Previous case", handler: () => move(-1) },
    { id: "results:close", keys: "escape", scope: "Experiment results", description: "Close the case", when: () => !!open, handler: close },
    { id: "results:pass", keys: "p", scope: "Experiment results", description: "Choose Pass in your review", when: () => !!open?.result && !active, handler: () => rate("pass") },
    { id: "results:fail", keys: "f", scope: "Experiment results", description: "Choose Fail in your review", when: () => !!open?.result && !active, handler: () => rate("fail") },
    ...FILTERS.map(([value, label], index) => ({ id: `results:filter-${index + 1}`, keys: String(index + 1), scope: "Experiment results", description: `Show ${label === "All" ? "all cases" : label.toLowerCase()}`, handler: () => onQuery({ status: value }, true) })),
  ], [visible.map(row => row.caseId).join(), query.caseId, query.status, active, runId, drafts]);

  if (experiment.isLoading) return <p role="status" className="text-13">Loading experiment results…</p>;
  if (experiment.error && (!data || gone)) return <p role="alert" className="text-13 text-rp-danger">{experiment.error.message}</p>;
  if (!data || !summary) return null;
  const count = (status: Status) => rows.filter(row => row.status === status).length, passed = count("pass"), waiting = active ? rows.filter(isWaiting).length : 0, unknown = count("inconclusive") - (active ? rows.filter(row => row.status === "inconclusive" && isWaiting(row)).length : 0), finished = data.results.filter(row => !row.checks.some(check => check.reason === "Pending evaluation")).length;
  const batchResult = experiments.find(item => item.id === data.id)?.batchResult, unfinishedBatch = batchResult && batchResult.state !== "finished" ? batchResult : null, stopped = unfinishedBatch?.state === "stopped" ? unfinishedBatch : null;
  const labels = experimentLabels(data), source = data.derivedFrom && experiments.find(item => item.id === data.derivedFrom!.experimentId);
  const unfinished = !active && !!release.data?.unfinished;
  const latest = open && summary.latest.get(open.caseId), reviewed = visible.flatMap(row => row.result ?? []);
  return <section aria-label="Experiment results" className="experiment-results space-y-3">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 space-y-1"><h2 className="[overflow-wrap:anywhere]">{data.name}</h2>
        <p className="text-13 text-rp-ink-muted [overflow-wrap:anywhere]">{data.datasetName} · revision {data.datasetVersion} · {unfinishedBatch ? `${savedRuns(unfinishedBatch, data.batch!)} saved` : <>{passed} / {plural(rows.length, "case")} passed ({percent(rows.length ? passed / rows.length : 0)}) · {count("fail")} failed · {unknown} could not be checked{waiting > 0 && ` · ${waiting} still being checked`}{passes > 1 && `, counting all ${passes} runs`}</>}.</p>
        {!!labels.length && <p className="flex flex-wrap items-center gap-2">{labels.map(label => <span key={label} className="results-label">{label}</span>)}
          {data.derivedFrom && <Link className="text-13" to={experimentPath(data.derivedFrom.experimentId)}>From {source?.name ?? "its source experiment"}</Link>}</p>}</div>
      <div className="flex items-center gap-3"><span role="status" className="rp-meta capitalize">{stopped ? "stopped" : batchResult?.state === "running" ? "running" : statusWords[data.status]}</span><Outcome status={active || unfinishedBatch ? null : passes > 1 ? count("fail") ? "fail" : unknown ? "inconclusive" : "pass" : allPromptsPassed(data) ? "pass" : data.verdict} text={stopped ? "No result" : active || unfinishedBatch ? "Running" : allPromptsPassed(data) ? "All cases passed" : undefined} /></div>
    </div>
    {active && <p role="status" aria-live="polite" className="text-13">{finished} of {plural(data.results.length, "case")} finished.</p>}
    {data.results.some(result => result.checks.some(check => check.source === "llm")) && <JudgeSpendSummary spend={data.summary.judgeSpend} localCalls={data.results.flatMap(result => result.checks).filter(check => check.sent && !check.usage).length} />}
    {stopped && <p className="results-warning">This batch was stopped. {savedRuns(stopped, data.batch!)} were saved, so the batch has no result.</p>}
    {!active && release.data?.outdated && <p className="results-warning">The dataset changed after this experiment. These are the results for the checks of revision {data.datasetVersion}. Regrade to use the current checks on the same runs.</p>}
    {!!data.partial?.missing.some(item => item.reason === "notSelected") && <p className="results-warning">This experiment left cases out, so it cannot be used for a release gate.</p>}
    {!!data.changedRuns?.length && <p role="status" className="results-warning">{data.changedRuns.length === 1 ? "The trace of 1 run has" : `The traces of ${data.changedRuns.length} runs have`} changed since this was graded. This result describes the steps from before. Start a new experiment to include the others.</p>}
    {experiment.error && <p role="alert" className="text-13 text-rp-danger">These results could not be refreshed. {experiment.error.message}</p>}
    {(error || data.error) && <p role="alert" className="text-13 text-rp-danger">{error || data.error}</p>}
    {notice && <p role="status" className="text-13">{notice}</p>}
    <div className="results-actions">
      {!active && <Button size="sm" variant="outline" disabled={data.status !== "completed"} onClick={() => setRegrade("rules")}>Regrade</Button>}
      {unfinished && <Button size="sm" variant="outline" onClick={() => setRegrade("unfinished")}>Retry unfinished checks</Button>}
      {active && <Button size="sm" variant="outline" disabled={busy} onClick={() => void perform(async () => { await evaluationsApi.cancel(data.id); await experiment.refetch(); setNotice("Cancelling. Checks that already finished keep their result; the rest will show as could not check."); })}>Cancel experiment</Button>}
      <ApproveBaseline experiment={{ ...data, failing: rows.filter(row => row.status === "fail").map(row => row.caseName) }} problem={release.data?.approval} onApproved={setNotice} />
      <details><summary>Reports and CI</summary><div className="flex flex-wrap items-center gap-2 pb-2">
        {(["json", "junit"] as const).map(format => <Button key={format} size="sm" variant="outline" disabled={busy} title="Lists each case result. The report fails unless every case passed. It has no prompts, responses or grader explanations, but a case can be named after an input or a reply." onClick={() => void perform(async () => {
        const blob = await evaluationsApi.report(data.id, format);
        downloadReport(blob, `evaluation-${data.id}.${format === "junit" ? "junit.xml" : "json"}`);
        setNotice("Report downloaded. It fails unless every case passed. Check the names of the cases before you share it, because a name can hold text of an input or a reply.");
      })}>Download {format === "junit" ? "JUnit" : "JSON"} report</Button>)}
        <Button size="sm" variant="outline" disabled={busy || active || unfinishedBatch?.state === "running"} title="One row for each case and run, with inputs, responses, reasons and your reviews. Opens in Excel, Numbers and Google Sheets." onClick={() => void perform(async () => {
          const passes = await evaluationsApi.passes(data.id), ids = passes.map(item => item.id), expected = data.batch?.passes ?? 1;
          if (passes.some(item => isActive(item.status))) throw new Error("Some runs of this experiment are not finished. Download the table when they are.");
          const [runs, notes] = await Promise.all([Promise.all(ids.map(id => evaluationsApi.experiment(id))), Promise.all(ids.map(id => evaluationsApi.reviews(id)))]);
          downloadReport(new Blob([resultsCsv(runs, new Map(ids.map((id, index) => [id, notes[index]])))], { type: "text/csv;charset=utf-8" }), `results-${data.id}.csv`);
          setNotice(`Table downloaded${ids.length < expected ? ` with ${ids.length} of ${expected} runs, because the others were never saved` : ""}. It holds the inputs and responses of the cases, so check it before you share it.`);
        })}>Download table (CSV)</Button>
        <CopyGateCommand candidate={data.id} baseline={approvedBaseline ? "approved" : null} />
      </div></details>
      {!active && <TagSummary cases={rows} mustPass={evidence?.policy.mustPassTags ?? data.gate?.mustPassTags ?? []} selected={query.tag} onSelect={tag => onQuery({ tag }, true)} />}
    </div>
    {query.caseId && !open && !active && <p role="alert" className="evaluation-alert">The linked case is unavailable in this experiment.</p>}
    <div className="results-toolbar">
      <div role="group" aria-label="Show results" className="evaluation-filter-chips">{FILTERS.map(([value, label]) => <button key={label} type="button" aria-pressed={query.status === value} onClick={() => onQuery({ status: value }, true)}>{label} {value ? shared.filter(row => row.status === value && !(active && value === "inconclusive" && isWaiting(row))).length : shared.length}</button>)}</div>
      {(query.tag || group) && <Button size="sm" variant="ghost" onClick={() => { onQuery({ tag: "" }, true); setFilter("All cases"); }}>Clear {query.tag ? `tag ${query.tag === "untagged:" ? "Untagged" : query.tag.slice(4)}` : filter}</Button>}
      {watched && !active && !sort && <Button size="sm" variant="outline" onClick={() => setWatched(false)}>Sort failures first</Button>}
      <Input type="search" aria-label="Search cases" placeholder="Search cases" value={search} onChange={event => setSearch(event.target.value)} />
      <SegmentedControl label="Columns" size="sm" value={view} onChange={value => onQuery({ view: value === "checks" ? "" : value }, true)} options={[{ value: "checks", label: "Checks" }, ...(passes > 1 ? [{ value: "repeats" as const, label: "Repeats" }] : []), { value: "history", label: "History" }]} />
    </div>
    {view === "history" && history.error && <div role="alert" className="evaluation-alert"><span>{history.error.message}</span><Button size="sm" variant="outline" onClick={() => void history.refetch()}>Try again</Button></div>}
    {view === "history" && history.data && !history.data.experiments.length && <p className="evaluation-meta">No finished full experiment on this dataset yet.</p>}
    <div className="results-layout" data-open={!!open || undefined}>
      {visible.length ? <ResultsMatrix rows={visible} view={view} running={active} selected={query.caseId} reviews={new Map([...summary.latest].map(([id, review]) => [id, review.rating]))} history={history.data} passes={passes}
        sort={sort} onSort={key => setSort(sort?.key !== key ? { key, descending: true } : sort.descending ? { key, descending: false } : null)} onOpen={(caseId, check) => show(caseId, check, false)} />
        : <div className="evaluation-empty"><p>No cases match these filters.</p><Button variant="outline" onClick={() => { onQuery({ status: "", tag: "" }, true); setFilter("All cases"); setSearch(""); }}>Clear filters</Button></div>}
      {open && <CasePanel row={open} group={query.check} position={{ index: at < 0 ? 0 : at, total: Math.max(1, visible.length) }} datasetId={data.datasetId} version={data.datasetVersion} onClose={close} onMove={step => { const next = visible[at + step]; if (next) show(next.caseId); }}
        actions={open.result?.status === "fail" && data.status === "completed" && data.origin !== "promptRun" && <section aria-label="Fix this" className="flex flex-wrap items-start gap-2">
          <FixCheckButton runId={open.result.runId} runFailed={false} failedCase={{ experimentId: data.id, caseId: open.caseId }} /><CopyFixBrief experimentId={data.id} caseId={open.caseId} /></section>}>
        {open.result && <div onKeyDown={saveReviewOnEnter} className="space-y-3">
          <p className="break-words text-13 text-rp-ink-muted">Latest human review: {reviews.error ? "Unavailable" : !reviews.data ? "Loading…" : latest ? `${latest.rating === "pass" ? "Pass" : "Fail"}${latest.note ? ` — ${latest.note}` : ""}` : "Not reviewed"}</p>
          <HumanReview cases={data.results} visible={reviewed.some(row => row.caseId === open.caseId) ? reviewed : [open.result, ...reviewed]} selected={open.caseId} onSelect={caseId => { if (caseId) show(caseId); }} drafts={drafts} onDraft={setDraft} onSettled={settleDraft} ratingRef={ratingField}
            busy={busy} active={active} reviews={reviews.data} error={reviews.error} onRetry={() => void reviews.refetch()}
            onSave={async (id, draft) => {
              setBusy(true); setNotice(""); setError("");
              try {
                await evaluationsApi.review(data.id, id, draft.rating, draft.note);
                const { data: saved = [] } = await reviews.refetch();
                if (!group) return id;
                const next = caseAfterReview(reviewed.map(row => row.caseId), reviewBreakdown(data.id, data.results, saved, sample).groups.get(filter), id);
                if (next) show(next);
                return next;
              } finally { setBusy(false); }
            }} /></div>}
      </CasePanel>}
    </div>
    {!open && !!drafts.size && <p className="evaluation-meta">{plural(drafts.size, "unsaved review")}. <Button variant="link" size="sm" onClick={() => show(drafts.has(remembered) ? remembered : [...drafts.keys()][0])}>Continue the review</Button></p>}
    {ready && <ReviewFilters summary={summary} agreement={judgeAgreement(data.results, summary.latest)} calibration={judgeCalibration(data.results, summary.latest)}
      total={data.results.length} filter={group ? filter : "All cases"} onFilter={setFilter}
      sample={sample} disabled={busy} onSample={next => { setSample(next); setFilter(`${next}% sample`); }} />}
    {regrade && <RegradeDialog experiment={data} mode={regrade} onClose={() => setRegrade(null)} onStarted={next => { setRegrade(null); void queryClient.invalidateQueries({ queryKey: ["evaluations"] }); if (mounted()) onStarted(next); }} />}
  </section>;
}
