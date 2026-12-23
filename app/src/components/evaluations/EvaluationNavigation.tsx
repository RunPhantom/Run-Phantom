import { Link, useSearchParams } from "react-router-dom";
import { Button } from "../ui/button";
import { Select } from "../ui/input";
import "./evaluation-workspace.css";

export type EvaluationView = "regression" | "evidence" | "findings" | "scenarios";
const views = [
  { id: "regression", label: "Datasets and experiments" },
  { id: "evidence", label: "External reports" },
  { id: "findings", label: "Compare findings" },
  { id: "scenarios", label: "Scenarios" },
] as const;

/** Sub-navigation for the Evaluations page only; Review queues and Prompts live in the sidebar. */
export function EvaluationNavigation({ active, onView }: { active: EvaluationView; onView: (view: EvaluationView) => void }) {
  return <nav aria-label="Evaluation workspaces" className="evaluation-navigation">
    <div className="evaluation-navigation-primary">
      {views.map(view => <Button key={view.id} variant="ghost" aria-current={active === view.id ? "page" : undefined} onClick={() => onView(view.id)}>{view.label}</Button>)}
    </div>
  </nav>;
}

const sections = [
  { id: "overview", label: "Overview" },
  { id: "experiments", label: "Experiments" },
  { id: "dataset", label: "Dataset" },
  { id: "compare", label: "Compare" },
  { id: "analysis", label: "Analysis" },
] as const;

export type EvaluationSection = typeof sections[number]["id"];
export type EvaluationTarget = EvaluationSection | "results" | "case";

export function requestedSection(params: URLSearchParams): EvaluationSection | undefined {
  return sections.find(section => section.id === params.get("section"))?.id;
}

export function focusEvaluationTarget(target: EvaluationTarget) {
  const selector = {
    overview: ".evaluation-workspace h1",
    experiments: "#evaluation-experiments",
    dataset: "#evaluation-dataset",
    results: "#evaluation-results",
    compare: '.evaluation-analysis-grid > section[aria-label="Experiment comparison"]',
    analysis: '.evaluation-analysis-grid > section[aria-label="Score distribution analysis"]',
    case: "#new-case select",
  }[target];
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) return;
  if (target !== "case") element.tabIndex = -1;
  element.focus({ preventScroll: true });
  const destination = target === "case" ? document.getElementById("new-case") : element;
  destination?.scrollIntoView({ block: "start" });
}

export function EvaluationSections({ hasDatasets }: { hasDatasets: boolean }) {
  const [params, setParams] = useSearchParams();
  const selected = requestedSection(params) ?? (params.has("experimentId") ? "experiments" : "overview");
  const available = sections.filter(({ id }) => id !== "dataset" || hasDatasets);
  function jump(id: string) {
    const next = new URLSearchParams(params);
    next.set("section", id);
    next.delete("caseId");
    return next;
  }

  return <nav aria-label="Evaluation sections" className="evaluation-sections">
    {available.map(({ id, label }) => <Link key={id} className="inline-flex" to={{ search: jump(id).toString() }} state={{ focusList: id === "experiments" }}
      aria-current={selected === id ? "location" : undefined} preventScrollReset>{label}</Link>)}
    <Select value="" aria-label="Jump to section" onChange={event => setParams(jump(event.target.value),
      { preventScrollReset: true, state: { focusList: event.target.value === "experiments" } })}>
      <option value="" disabled>Jump to…</option>
      {available.map(({ id, label }) => <option value={id} key={id}>{label}</option>)}
    </Select>
  </nav>;
}
