import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Upload } from "lucide-react";
import { DatasetsTable } from "../../components/evaluations/EvaluationOverview";
import { datasetRows } from "../../components/evaluations/overview-model";
import { Field, Select } from "../../components/evaluations/field";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { PageHeader } from "../../components/ui/typography";
import { plural } from "../../utils/helpers";
import { EvaluationAlert, RefreshButton, useDatasets, useExperiments, useRefreshEvaluations } from "./data";
import { NewDatasetButton, useNewDataset, useOpenDataset } from "./dataset-parts";
import { DATASETS_PATH, datasetPath } from "./legacy-path";
import { WorkspaceNotice } from "./workspace";

const SORTS = { newest: "Newest first", name: "Name", attention: "Lowest pass rate" } as const;
/** Short lists need no tools. */
const TOOLS_FROM = 6;

export function DatasetsPage() {
  const navigate = useNavigate();
  const datasets = useDatasets(), experiments = useExperiments();
  const list = datasets.data ?? [];
  const [params, setParams] = useSearchParams();
  const query = params.get("q") ?? "", sort = params.get("sort") ?? "newest";
  const words = query.trim().toLowerCase(), found = list.filter(item => item.name.toLowerCase().includes(words));
  const rate = new Map(datasetRows(found, experiments.data ?? []).map(row => [row.dataset.id, row.latestCompleted?.summary.passRate ?? 2]));
  // The daemon lists the newest first.
  const shown = sort === "name" ? [...found].sort((a, b) => a.name.localeCompare(b.name)) : sort === "attention" ? [...found].sort((a, b) => rate.get(a.id)! - rate.get(b.id)!) : found;
  const set = (name: string, value: string) => setParams(current => { const next = new URLSearchParams(current); if (value) next.set(name, value); else next.delete(name); return next; }, { replace: true, preventScrollReset: true });
  const create = useNewDataset({ onCreated: useOpenDataset() });
  const refresh = useRefreshEvaluations();
  return <div className="evaluation-workspace">
    <PageHeader title="Datasets" className="evaluation-header" description="Each dataset holds test cases taken from real runs."
      actions={<>
        <RefreshButton disabled={datasets.isFetching || experiments.isLoading} onRefresh={refresh} />
        <Button asChild variant="outline"><Link to={`${DATASETS_PATH}/import`}><Upload aria-hidden="true" />Import</Link></Button>
        {!!list.length && <NewDatasetButton primary onClick={create.open} />}
      </>} />
    <EvaluationAlert message={(datasets.error ?? experiments.error)?.message} onRefresh={refresh} />
    <WorkspaceNotice />
    {datasets.isLoading ? <p role="status" className="evaluation-meta">Loading datasets…</p>
      : datasets.isError ? <p className="evaluation-meta">Datasets are unavailable. Refresh evaluations to try again.</p>
        : !list.length ? <div className="evaluation-empty">
          <p>No datasets yet. Create one, import cases from a CSV or JSONL file, or open a run and choose Evaluate run from its menu.</p>
          <span className="flex flex-wrap gap-2"><Button onClick={create.open}>Create a dataset</Button><Button asChild variant="outline"><Link to={`${DATASETS_PATH}/import`}>Import cases</Link></Button></span>
        </div>
          : <section aria-label="Saved datasets" className="space-y-3">
            {(list.length >= TOOLS_FROM || !!query) && <div className="evaluation-dataset-tools">
              <Field label="Search datasets"><Input type="search" value={query} onChange={event => set("q", event.target.value)} placeholder="Dataset name" /></Field>
              <Field label="Sort by"><Select value={sort in SORTS ? sort : "newest"} onChange={event => set("sort", event.target.value === "newest" ? "" : event.target.value)}>{Object.entries(SORTS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</Select></Field>
            </div>}
            <p role="status" className="evaluation-meta">{query ? `${shown.length} of ${plural(list.length, "dataset")}` : plural(list.length, "dataset")}</p>
            {!shown.length ? <div className="evaluation-empty"><p>No datasets match “{query}”.</p><Button variant="outline" onClick={() => set("q", "")}>Clear search</Button></div> : <DatasetsTable datasets={shown} experiments={experiments.data ?? []}
              unavailable={experiments.isLoadingError ? "Unavailable" : experiments.isLoading ? "Loading…" : undefined}
              onOpen={id => void navigate(datasetPath(id, "latest"))} />}
          </section>}
    {create.dialog}
  </div>;
}
