import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { evaluationsApi, type Comparison, type Experiment } from "../../api/evaluations";
import { wordDiff, type DiffPart } from "../playground/word-diff";
import { ruleLabel } from "./RuleEditor";
import { measurement, Verdict } from "./SnapshotPreview";

type Result = Experiment["results"][number];
type Row = Comparison["cases"][number];

function useFrozen(id: string) {
  return useQuery({
    queryKey: ["evaluations", "experiment", id],
    queryFn: ({ signal }) => evaluationsApi.experiment(id, signal),
    staleTime: query => query.state.data?.status === "completed" ? Infinity : 0,
  });
}

function Response({ result, side, name, parts }: {
  result: Result; side: "Baseline" | "Candidate"; name: string; parts: DiffPart[] | null;
}) {
  const { snapshot } = result;
  const skip = side === "Baseline" ? "added" : "removed";
  return <section aria-label={side + " evidence"} className="evaluation-response">
    <header><div><span className="evaluation-meta">{side}</span><h4>{name}</h4></div><Verdict status={result.status} /></header>
    {result.inputMatch !== "match" && <p>Input {result.inputMatch}. This response cannot be graded against this case.</p>}
    {(!snapshot.output.complete || snapshot.redacted || snapshot.truncated) && <p>Some evidence was withheld or incomplete.</p>}
    <pre>{snapshot.output.value === null ? "Response unavailable" : snapshot.output.value === "" ? "(Empty response)" :
      parts ? parts.map((part, index) => part.kind === skip ? null : part.kind === "same" ? part.text :
        part.kind === "added" ? <ins key={index}>{part.text}</ins> : <del key={index}>{part.text}</del>) : snapshot.output.value}</pre>
    <div className="evaluation-meta">Tool path{!snapshot.toolsComplete && " · partial capture"}</div>
    <div className="evaluation-tool-path">{snapshot.tools.length ? snapshot.tools.map((tool, index) =>
      <Link key={tool.spanId} data-error={tool.error} to={`/runs/${encodeURIComponent(result.runId)}/span/${encodeURIComponent(tool.spanId)}`}>
        {index + 1}. {tool.name}{tool.error && " · error"}
      </Link>) : snapshot.toolsComplete ? "No tool calls" : "Unavailable"}</div>
    <Link to={`/runs/${encodeURIComponent(result.runId)}`}>Open {side.toLowerCase()} run ↗</Link>
  </section>;
}

function Evidence({ left, right, names }: { left: Result; right: Result; names: [string, string] }) {
  const a = left.snapshot.output, b = right.snapshot.output;
  const parts = useMemo(() => a.complete && b.complete && a.value !== null && b.value !== null
    && left.inputMatch === "match" && right.inputMatch === "match" ? wordDiff(a.value, b.value) : null, [a, b, left.inputMatch, right.inputMatch]);
  const changed = left.checks.flatMap((check, index) => check.status !== right.checks[index]?.status ? [index] : []);
  return <>
    <div className="evaluation-rule-deltas">
      {changed.length === 0 ? <span className="evaluation-meta">No rule verdict changed.</span> : changed.map(index =>
        <div key={index}><strong>{left.case.rules[index] ? ruleLabel(left.case.rules[index]) : "Retained check"}</strong>
          <span><Verdict status={left.checks[index].status} /> → <Verdict status={right.checks[index].status} /></span>
          <p>{right.checks[index].reason}</p>
        </div>)}
    </div>
    <div className="evaluation-evidence-pair">
      <Response side="Baseline" name={names[0]} result={left} parts={parts} />
      <Response side="Candidate" name={names[1]} result={right} parts={parts} />
    </div>
  </>;
}

export function CaseReview({ cases, baseline, candidate }: { cases: Row[]; baseline: string; candidate: string }) {
  const [selection, setSelection] = useState("");
  const a = useFrozen(baseline), b = useFrozen(candidate);
  const selected = cases.find(item => item.caseId === selection) ?? cases[0];
  const left = a.data?.results.find(item => item.caseId === selected.caseId);
  const right = b.data?.results.find(item => item.caseId === selected.caseId);
  const { totalTokens, durationMs, costUsd } = selected.deltas;
  return <div className="evaluation-case-review">
    <ul aria-label="Compared cases">{cases.map((item, index) =>
      <li key={item.caseId}>
        <button type="button" aria-pressed={selected === item} onClick={() => setSelection(item.caseId)}
          onKeyDown={event => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            const direction = ["ArrowDown", "j"].includes(event.key) ? 1 : ["ArrowUp", "k"].includes(event.key) ? -1 : 0;
            if (!direction) return;
            event.preventDefault();
            const next = index + direction;
            if (!cases[next]) return;
            setSelection(cases[next].caseId);
            event.currentTarget.closest("ul")?.querySelectorAll("button")[next]?.focus();
          }}>
          <strong>{item.caseName}<span className="sr-only">: </span><span data-change={item.change}>{item.change}</span></strong>
          <span className="evaluation-meta">{item.baseline} → {item.candidate}</span>
        </button>
      </li>)}</ul>
    <div key={selected.caseId} className="evaluation-review-focus rp-fade-rise" aria-label="Case evidence">
      <div className="evaluation-deltas">
        <span>Tokens <b>{measurement(totalTokens)}</b></span>
        <span>Duration <b>{measurement(durationMs, " ms")}</b></span>
        <span>Reported cost <b>{measurement(costUsd, " USD")}</b></span>
      </div>
      {a.isError || b.isError ? <p role="alert">Could not load the frozen evidence. <button type="button" onClick={() => { void a.refetch(); void b.refetch(); }}>Retry</button></p>
        : a.data?.status !== "completed" || b.data?.status !== "completed" ? <p>Loading frozen evidence…</p>
        : !left || !right ? <p>Case evidence unavailable.</p>
        : <Evidence left={left} right={right} names={[a.data.name, b.data.name]} />}
    </div>
  </div>;
}
