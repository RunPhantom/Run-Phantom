import { OUTCOME_WORDS } from "./outcome";
import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, Check, CircleHelp, X } from "lucide-react";
import type { TrialAnalysis, TrialCase, TrialPattern, TrialReview } from "../../../../src/evaluations/trials-protocol";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogTrigger } from "../ui/dialog";
import "./trial-matrix.css";

const pageSize = 8;
const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
const checkNames: Readonly<Record<string, string>> = {
  output: "Response text", json: "JSON syntax", jsonPath: "JSON value", tools: "Tool path",
  toolArgument: "Tool arguments", toolCount: "Tool attempts", budget: "Usage or latency", errors: "Span errors",
  rubric: "Model rubric", other: "Other check",
};
const reviewNames: Record<TrialReview, string> = { agree: "Agreed", falsePass: "Human fail", falseFail: "Human pass", excluded: "Review excluded" };
const icons = { pass: Check, fail: X, inconclusive: CircleHelp };
const repeated = (row: TrialCase) => row.checks.some(check => check.failedTrials.length > 1);
const disagreed = (row: TrialCase) => row.outcomes.some(outcome => outcome.review === "falsePass" || outcome.review === "falseFail");

type Filter = TrialPattern | "all" | "repeated" | "disagreed";
type OpenCase = (experimentId: string, caseId: string) => void;

function CaseEvidence({ row, trials, onOpen }: { row: TrialCase; trials: TrialAnalysis["trials"]; onOpen: OpenCase }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const opening = useRef(false);
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild>
      <button ref={trigger} type="button" className="trial-case" aria-label={`Inspect ${row.name}`}>
        <span className="flex items-start gap-1">{row.name}<ArrowUpRight className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" /></span>
        <span className="evaluation-meta">{row.counts.pass}/{row.counts.total} passed{repeated(row) && " · Repeated failures"}</span>
      </button>
    </DialogTrigger>
    <DialogContent className="max-w-2xl [overflow-wrap:anywhere]" title={row.name}
      onCloseAutoFocus={event => {
        if (!opening.current) return;
        opening.current = false;
        event.preventDefault();
        // Opening an experiment may move focus to its results. Otherwise keep the reader's place in the table.
        if (document.activeElement === document.body) trigger.current?.focus({ preventScroll: true });
      }}
      description={`${row.counts.pass} passed · ${row.counts.fail} failed · ${row.counts.inconclusive} could not be checked`}>
      <div className="mt-5 space-y-4 text-13">
        {repeated(row) && <section className="space-y-2 rounded-md bg-rp-canvas-blue p-3">
          <h3 className="font-semibold">Repeated failures</h3>
          {row.checks.map((check, index) => check.failedTrials.length > 1 && <p key={index}>
            Check {index + 1} · {checkNames[check.kind]} · {check.failedTrials.length} of {trials.length} trials failed
          </p>)}
        </section>}
        <ul className="divide-y divide-rp-line-muted">
          {row.outcomes.map((outcome, i) => {
            const failed = row.checks.flatMap((check, index) => check.failedTrials.includes(i) ? [index + 1] : []);
            return <li key={outcome.experimentId} className="flex flex-wrap items-center justify-between gap-x-4 py-2">
              <div className="min-w-0 flex-[1_1_240px]">
                <button type="button" aria-label={`Open experiment ${trials[i].name}`} className="inline-flex min-h-11 items-center text-left font-semibold text-rp-blue hover:underline"
                  onClick={() => {
                    opening.current = true;
                    setOpen(false);
                    onOpen(outcome.experimentId, row.caseId);
                  }}>{trials[i].name}</button>
                <p className="flex flex-wrap items-center gap-2 text-xs text-rp-ink-muted">
                  <span className="evaluation-outcome" data-outcome={outcome.status}>{OUTCOME_WORDS[outcome.status]}</span>
                  {!!failed.length && <span>Failed {failed.length === 1 ? "check" : "checks"} {failed.join(", ")}</span>}
                  {outcome.review && <span>{reviewNames[outcome.review]}</span>}
                </p>
              </div>
              <div className="flex flex-wrap gap-x-4">
                <Link className="inline-flex min-h-11 items-center text-rp-blue hover:underline" to={`/runs/${encodeURIComponent(outcome.runId)}`}>Open run</Link>
                <Link className="inline-flex min-h-11 items-center text-rp-blue hover:underline" to={`/review-queues?runId=${encodeURIComponent(outcome.runId)}`}>Review in queue</Link>
              </div>
            </li>;
          })}
        </ul>
        <p className="text-xs text-rp-ink-muted">The experiment keeps frozen evidence. A source run may have changed or been deleted.</p>
      </div>
    </DialogContent>
  </Dialog>;
}

export function TrialMatrix({ analysis, onOpen }: { analysis: TrialAnalysis; onOpen: OpenCase }) {
  const [filter, setFilter] = useState<Filter>("all");
  const [page, setPage] = useState(0);
  const { cases, trials, summary, reviews, patterns } = analysis;
  const compared = reviews.agree + reviews.falsePass + reviews.falseFail;
  const options: [Filter, string, number][] = [
    ["all", "All cases", cases.length], ["alwaysPassed", "Always passed", patterns.alwaysPassed],
    ["sometimesPassed", "Sometimes passed", patterns.sometimesPassed], ["neverPassed", "Never passed", patterns.neverPassed],
    ["unresolved", "Unresolved", patterns.unresolved], ["repeated", "Repeated failures", cases.filter(repeated).length],
    ["disagreed", "Disagreements", cases.filter(disagreed).length],
  ];
  const filtered = cases.filter(row => filter === "all" || row.pattern === filter || (filter === "repeated" && repeated(row)) || (filter === "disagreed" && disagreed(row)));
  const start = page * pageSize;
  return <div aria-label="Repeated trial results" className="space-y-3 border-t border-rp-line-muted pt-4 text-13">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div>
        <h3 className="[overflow-wrap:anywhere]">{analysis.dataset.name} · Revision {analysis.dataset.version}</h3>
        <p role="status" className="evaluation-meta">{trials.length} selected trials · {plural(cases.length, "case")} · {summary.total} case-trial outcomes</p>
      </div>
      <span className="evaluation-outcome" data-outcome={analysis.gate.pass ? "pass" : "fail"}>Gate {analysis.gate.pass ? "passed" : "blocked"}</span>
    </div>
    <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 tabular-nums">
      <p>Pass: {summary.pass} · Fail: {summary.fail} · Could not check: {summary.inconclusive}</p>
      <p className="flex flex-wrap gap-x-4 gap-y-1">
        <span>Observed pass: {percent(summary.passRate)}</span>
        <span>Resolved coverage: {percent(summary.resolvedCoverage)}</span>
      </p>
    </div>
    {(compared > 0 || reviews.excluded > 0) && <p className="evaluation-meta">
      Latest human reviews · {compared ? `${reviews.agree} of ${compared} agreed` : "No comparable verdicts"} · {plural(reviews.falsePass, "false pass", "false passes")} · {plural(reviews.falseFail, "false fail")} · {reviews.excluded} excluded
    </p>}
    <div role="group" aria-label="Filter trial cases" className="evaluation-filter-chips trial-filters">
      {options.map(([key, label, count]) => <button key={key} type="button" disabled={!count} aria-pressed={filter === key}
        onClick={() => { setFilter(key); setPage(0); }}>{label} <span className="ml-1 tabular-nums">{count}</span></button>)}
    </div>
    <p className="evaluation-meta">Select a case to inspect its checks and runs. Select a verdict to open the experiment. <span className="sm:hidden">Swipe or use the arrow keys to see more trials.</span></p>
    <div className="evaluation-table-scroll trial-scroll" role="region" tabIndex={0} aria-label="Trial outcomes">
      <table className="trial-matrix">
        <caption className="sr-only">Case outcomes by experiment</caption>
        <thead><tr>
          <th scope="col">Case</th>
          {trials.map((trial, index) => <th key={trial.experimentId} scope="col">
            <span className="mr-1.5 font-mono text-rp-ink-muted">{index + 1}</span>{trial.name}
            {(trial.status === "cancelled" || trial.executionError) && <span className="block text-rp-warning">{trial.status === "cancelled" ? "Cancelled" : "Execution error"}</span>}
          </th>)}
        </tr></thead>
        <tbody>{filtered.slice(start, start + pageSize).map(row => <tr key={row.caseId}>
          <th scope="row"><CaseEvidence row={row} trials={trials} onOpen={onOpen} /></th>
          {row.outcomes.map((outcome, index) => {
            const Icon = icons[outcome.status];
            return <td key={outcome.experimentId}>
              <button type="button" className="trial-verdict" data-outcome={outcome.status} onClick={() => onOpen(outcome.experimentId, row.caseId)}
                aria-label={`${trials[index].name}: ${OUTCOME_WORDS[outcome.status]}`} aria-description={outcome.review ? reviewNames[outcome.review] : undefined}>
                <span className="inline-flex items-center gap-1"><Icon aria-hidden="true" className="size-3.5" />{OUTCOME_WORDS[outcome.status]}</span>
                {outcome.review && <span className="text-xs font-normal text-rp-ink-soft">{reviewNames[outcome.review]}</span>}
              </button>
            </td>;
          })}
        </tr>)}</tbody>
      </table>
    </div>
    {filtered.length > pageSize && <div className="evaluation-pagination">
      <p className="evaluation-meta" role="status">{start + 1 === filtered.length
        ? `Case ${filtered.length} of ${filtered.length}`
        : `${start + 1}–${Math.min(start + pageSize, filtered.length)} of ${filtered.length} cases`}</p>
      <div>
        <Button variant="outline" disabled={!page} onClick={() => setPage(page - 1)}>Previous cases</Button>
        <Button variant="outline" disabled={start + pageSize >= filtered.length} onClick={() => setPage(page + 1)}>Next cases</Button>
      </div>
    </div>}
    <details>
      <summary>How to read these results</summary>
      <ul className="list-disc space-y-2 pl-4 text-13 text-rp-ink-soft">
        <li>Any outcome that could not be checked puts a case in Unresolved. Repeated failures require the same check to fail in two or more trials.</li>
        <li>Review disagreements compare the automatic verdict with the human rating. A false pass means a human marked an automatic pass as failed. A false fail means the reverse.</li>
        <li>Pass rate with unresolved results: {percent(summary.unresolvedBounds.lower)}–{percent(summary.unresolvedBounds.upper)}. This range reflects missing evidence and is not a confidence interval.</li>
        {analysis.gate.reasons.map(reason => <li key={reason}>{reason}</li>)}
        {analysis.limitations.filter(text => !text.includes("confidence interval")).map(text => <li key={text}>{text}</li>)}
      </ul>
    </details>
  </div>;
}
