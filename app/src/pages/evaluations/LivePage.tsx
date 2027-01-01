import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { usePolledQuery } from "../../hooks/use-polled-query";
import { Link, useSearchParams } from "react-router-dom";
import { Plus, ScanSearch } from "lucide-react";
import { liveApi, type StandingCheck } from "../../api/evaluations-f";
import { LiveCheckCard } from "../../components/evaluations/LiveCheckCard";
import { LiveCheckDialog } from "../../components/evaluations/LiveCheckDialog";
import { LiveNavigation } from "../../components/evaluations/LiveParts";
import { PatternList } from "../../components/evaluations/PatternList";
import { checksKey, failuresKey, PATTERNS_PATH, useLiveRefresh } from "../../components/evaluations/live-model";
import { DisabledReason } from "../../components/evaluations/field";
import { RegressionMonitor } from "../../components/evaluations/RegressionMonitor";
import { Button } from "../../components/ui/button";
import { Skeleton } from "../../components/ui/skeleton";
import { SegmentedControl } from "../../components/ui/tabs";
import { PageHeader } from "../../components/ui/typography";
import { EvaluationAlert, useRefreshEvaluations } from "./data";
import { DatasetPicker, RevisionState } from "./dataset-parts";
import { DATASETS_PATH, datasetPath } from "./legacy-path";
import { datasetLink, useDatasetWorkspace } from "./use-dataset-workspace";

const RANGES = ["7", "14", "30"] as const, MAX_CHECKS = 10, FULL_ID = "live-checks-full";

export function LivePage() {
  const [params, setParams] = useSearchParams();
  const range = RANGES.find(value => value === params.get("range")) ?? "14";
  const [editing, setEditing] = useState<StandingCheck | "new" | "review" | null>(null);
  const newCheck = useRef<HTMLButtonElement>(null), page = useRef<HTMLDivElement>(null);
  const checks = useQuery({ queryKey: checksKey, queryFn: ({ signal }) => liveApi.checks(signal), refetchOnWindowFocus: true });
  const refresh = useRefreshEvaluations();
  useLiveRefresh();
  const list = checks.data, full = (list?.length ?? 0) >= MAX_CHECKS;
  const focusNew = () => newCheck.current ?? page.current?.querySelector<HTMLElement>("h1");
  return <>
    <LiveNavigation />
    <div ref={page} className="evaluation-workspace">
      <PageHeader title="Live checks" className="evaluation-header" description="Checks that Run Phantom applies to every new run on this machine."
        actions={!!list?.length && <Button ref={newCheck} disabled={full} aria-describedby={full ? FULL_ID : undefined} onClick={() => setEditing("new")}><Plus aria-hidden="true" />New live check</Button>} />
      <DisabledReason id={FULL_ID} reason={full && `You have ${MAX_CHECKS} live checks, the maximum. Delete one to add another.`} />
      <EvaluationAlert message={checks.error ? `Could not load your live checks. ${checks.error.message}` : undefined} onRefresh={refresh} />
      {!!list?.length && <div className="live-toolbar"><SegmentedControl label="Period" size="sm" value={range} options={RANGES.map(value => ({ value, label: `${value} days` }))}
        onChange={value => { const next = new URLSearchParams(params); if (value === "14") next.delete("range"); else next.set("range", value); setParams(next, { replace: true, preventScrollReset: true }); }} /></div>}
      {checks.isLoading ? <div role="status" aria-label="Loading live checks" className="live-list"><Skeleton className="h-64" /><Skeleton className="h-64" /></div>
        : list?.length ? <div className="live-list">{list.map(check => <LiveCheckCard key={check.id} check={check} days={Number(range)} onEdit={() => setEditing(check)} onDeleted={() => { requestAnimationFrame(() => focusNew()?.focus()); }} />)}</div>
          : list && <EmptyChecks button={newCheck} onReview={() => setEditing("review")} onCreate={() => setEditing("new")} />}
      <RepeatedErrors />
      <WatchDataset />
    </div>
    {editing && <LiveCheckDialog check={typeof editing === "string" ? null : editing} review={editing === "review"} onClose={() => setEditing(null)} returnFocus={focusNew} />}
  </>;
}

function EmptyChecks({ onReview, onCreate, button }: { onReview: () => void; onCreate: () => void; button: React.Ref<HTMLButtonElement> }) {
  return <section aria-labelledby="live-empty" className="evaluation-panel live-empty">
    <h2 id="live-empty">Find out when a run goes wrong, without looking</h2>
    <p>Let Run Phantom review every new run. It looks for tools that failed, replies that stop in the middle and claims that the tool results do not support, about two seconds after the last step of a run.</p>
    <Button onClick={onReview}><ScanSearch aria-hidden="true" />Review every new run</Button>
    <p>Or say yourself what must be true for a run to pass:</p>
    <ul>
      <li>“No step fails”</li><li>“issue_refund is called at most once”</li><li>“A run uses at most 20,000 tokens”</li>
    </ul>
    <Button ref={button} variant="outline" onClick={onCreate}><Plus aria-hidden="true" />New live check</Button>
    <p className="evaluation-meta">Everything stays on this machine and costs nothing, unless you add a check that asks a model.</p>
  </section>;
}

function RepeatedErrors() {
  const failures = usePolledQuery({ queryKey: failuresKey(7), queryFn: ({ signal }) => liveApi.failures(7, signal), refetchInterval: 60_000 });
  const repeated = failures.data?.groups.filter(group => group.runs > 1 && group.state !== "resolved").slice(0, 3) ?? [];
  if (!repeated.length) return null;
  return <section aria-labelledby="live-repeated" className="evaluation-panel">
    <div className="evaluation-panel-head"><h2 id="live-repeated">Repeated errors, last 7 days</h2><Link to={PATTERNS_PATH}>See all</Link></div>
    <PatternList patterns={repeated} range="7" label="Most frequent errors" compact />
  </section>;
}

function WatchDataset() {
  const [params, setParams] = useSearchParams();
  const linked = params.has("dataset"), [open, setOpen] = useState(linked);
  return <details className="evaluation-management live-watch" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Watch a dataset</summary>
    {open && <WatchedDataset params={params} setParams={setParams} />}
  </details>;
}
function WatchedDataset({ params, setParams }: { params: URLSearchParams; setParams: ReturnType<typeof useSearchParams>[1] }) {
  const workspace = useDatasetWorkspace(datasetLink(params, "dataset")), refresh = useRefreshEvaluations();
  const { datasets, datasetId, visibleRevision } = workspace;
  return <div className="space-y-4">
    <p className="evaluation-meta">Compares runs that have the same input as a saved case with that case. It stops when you leave this page.</p>
    <EvaluationAlert message={workspace.error} onRefresh={refresh} />
    {datasets.isLoading ? <p role="status" className="evaluation-meta">Loading datasets…</p>
      : datasets.isError ? <p className="evaluation-meta">Datasets are unavailable. Refresh evaluations to try again.</p>
        : !datasets.data?.length ? <p className="evaluation-empty-note">You have no dataset yet. <Link to={DATASETS_PATH}>Create a dataset</Link> first.</p>
          : <section aria-label="Watched dataset" className="space-y-4">
            <DatasetPicker workspace={workspace} onSelect={(dataset, version) => {
              const next = new URLSearchParams(params);
              next.set("dataset", dataset);
              next.set("version", String(version));
              setParams(next, { preventScrollReset: true });
            }} />
            <RevisionState workspace={workspace} />
            {visibleRevision && (visibleRevision.cases.length
              ? <RegressionMonitor key={`${visibleRevision.datasetId}:${visibleRevision.version}`} revision={visibleRevision} />
              : <p className="evaluation-empty-note">This revision has no cases to check runs against. <Link to={datasetPath(datasetId, visibleRevision.version)}>Open the dataset</Link></p>)}
          </section>}
  </div>;
}
