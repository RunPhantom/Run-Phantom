import type { ExperimentSummary } from "../../api/evaluations";
import { Field, Select } from "./field";
import { experimentLabels } from "./results-model";
import { moment } from "../../utils/dates";

/** Tells experiments with the same name apart. */
export const experimentOptionLabel = (item: ExperimentSummary) => [item.name, `r${item.datasetVersion}`, moment(item.createdAt), ...experimentLabels(item)].join(" · ");

/** Both sides of a comparison. Choosing either one compares at once. */
export function BaselinePicker({ experiments, dataset, baseline, candidate, approvedName, onChange }: {
  experiments: ExperimentSummary[]; dataset: string; baseline: string; candidate: string; approvedName: string | null; onChange: (side: "baseline" | "candidate", id: string) => void;
}) {
  const of = (id: string) => experiments.find(item => item.id === id), own = of(candidate)?.datasetId ?? dataset;
  const finished = experiments.filter(item => item.status === "completed"), candidates = experiments.filter(item => item.status !== "cancelled" && (!dataset || item.datasetId === dataset));
  const options = (items: ExperimentSummary[], value: string) => <>
    {value && value !== "approved" && !items.some(item => item.id === value) && <option value={value}>{of(value)?.name ?? `Outside the current list · ${value}`}</option>}
    {items.map(item => <option key={item.id} value={item.id}>{experimentOptionLabel(item)}</option>)}</>;
  return <div className="grid gap-3 sm:grid-cols-2">
    <Field label="Compare baseline"><Select value={baseline} onChange={event => onChange("baseline", event.target.value)}><option value="">Choose baseline</option>
      {(approvedName !== null || baseline === "approved") && <option value="approved">Approved baseline{approvedName ? `: ${approvedName}` : ""}</option>}
      {options(finished.filter(item => (!own || item.datasetId === own) && item.id !== candidate), baseline)}</Select></Field>
    <Field label="Compare candidate"><Select value={candidate} onChange={event => onChange("candidate", event.target.value)}><option value="">Choose candidate</option>{options(candidates, candidate)}</Select></Field>
  </div>;
}
