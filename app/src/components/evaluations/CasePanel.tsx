import { useEffect, useRef, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, ChevronLeft, ChevronRight, X } from "lucide-react";
import type { CaseResult, RuleResult, Status } from "../../../../src/evaluations/protocol";
import { useIsCompactWorkspace } from "../../hooks/use-mobile";
import { Button } from "../ui/button";
import { Dialog, DialogContent } from "../ui/dialog";
import { CaseOutcomes } from "../verification/RunOutcomes";
import { JudgeUsageLine } from "./JudgeCost";
import { ruleLabel } from "./RuleEditor";
import { measurement, SnapshotPreview } from "./SnapshotPreview";
import { Outcome } from "./outcome";
import { checkGroup, type CaseRow, type CheckGroup } from "./results-model";
import { datasetPath } from "../../pages/evaluations/legacy-path";

const shown = (value: unknown): string => value === null || value === undefined ? "Unavailable" : typeof value === "string" ? value === "" ? "(Empty text)" : value : JSON.stringify(value);
export const stepPath = (runId: string, spanId: string) => `/runs/${encodeURIComponent(runId)}/span/${encodeURIComponent(spanId)}`;
const MET = { yes: "Met", no: "Not met", unknown: "Cannot tell" } as const;

/** One check with everything that is known about its answer. */
export function CheckDetail({ check, result, index, before = null }: { check: RuleResult; result: CaseResult; index: number; before?: Status | null }) {
  const rule = result.case.rules[index], step = (spanId: string) => result.snapshot.tools.find(tool => tool.spanId === spanId)?.name;
  return <li className="case-check" data-group={checkGroup(rule)} data-outcome={check.status}>
    <div className="flex items-start justify-between gap-3">
      <p className="min-w-0 font-medium [overflow-wrap:anywhere]">{rule ? ruleLabel(rule) : "Retained check"}</p>
      <span className="case-check-verdict">{before && before !== check.status && <><Outcome status={before} /><span aria-hidden="true">→</span><span className="sr-only">then</span></>}<Outcome status={check.status} /></span>
    </div>
    <p className="text-rp-ink-muted [overflow-wrap:anywhere]">{check.reason}</p>
    {check.requirements && <ul className="space-y-1">{check.requirements.map(({ id, met, note, spanId }) => <li key={id} className="[overflow-wrap:anywhere]">
      <strong>{MET[met]}:</strong> {rule?.kind === "rubric" ? rule.requirements?.find(item => item.id === id)?.text ?? id : id}{note && <span className="text-rp-ink-muted"> {note}</span>}
      {spanId && <> <Link to={stepPath(result.runId, spanId)}>See {step(spanId) ?? "the cited step"}</Link></>}</li>)}</ul>}
    {check.source === "llm" && <><p aria-label="Model judge score">Score: {measurement(check.score)}</p>
      {check.reusedFrom ? <p>Kept from <Link to={`/evaluations/experiments/${encodeURIComponent(check.reusedFrom.experimentId)}`}>an earlier experiment</Link>, judged {new Date(check.reusedFrom.judgedAt).toLocaleString()}.</p> : <JudgeUsageLine usage={check.usage} />}</>}
    {(check.redacted || check.truncated) && <p className="text-rp-warning">{check.redacted ? "Sensitive values were redacted. " : ""}{check.truncated ? "Some expected or actual text was cut short." : ""}</p>}
    <details><summary title={`Evaluator ${check.evaluatorVersion}`}>Expected and actual values</summary><dl className="space-y-2">
      <div><dt className="font-medium">Expected</dt><dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{shown(check.expected)}</dd></div>
      <div><dt className="font-medium">Actual</dt><dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{shown(check.actual)}</dd></div></dl></details>
    {!!check.spanIds.length && <p className="flex flex-wrap gap-x-4">{check.spanIds.map((spanId, at) => <Link key={spanId} to={stepPath(result.runId, spanId)}>Open {step(spanId) ?? (spanId === result.snapshot.output.spanId ? "the response step" : `step ${at + 1}`)}</Link>)}</p>}
  </li>;
}

export function ToolPath({ result, changedStep, limit = 200 }: { result: CaseResult; changedStep?: number; limit?: number }) {
  const { tools, toolsComplete } = result.snapshot;
  return <div className="evaluation-tool-path">{tools.length ? tools.slice(0, limit).map((tool, index) =>
    <Link key={tool.spanId} data-error={tool.error} aria-current={changedStep === index ? "step" : undefined} to={stepPath(result.runId, tool.spanId)}>{index + 1}. {tool.name}{tool.error && " · error"}</Link>)
    : <span className="evaluation-meta">{toolsComplete ? "No tool calls" : "Tool calls were not recorded completely."}</span>}</div>;
}

const NO_RUN = { newCase: "This case was added after the experiment ran, so it has no result here.", noRun: "No run was given for this case. It counts as could not check.", notSelected: "This case was left out on purpose, so this experiment cannot decide a release." };

function Details({ row, datasetId, version, children }: { row: CaseRow; datasetId: string; version: number; children?: ReactNode }) {
  const { result } = row, edit = <Link to={`${datasetPath(datasetId)}/cases/${encodeURIComponent(row.caseId)}`}>Edit checks</Link>;
  if (!result) return <><p>{NO_RUN[row.missing ?? "noRun"]}</p><p>{edit}</p></>;
  const checks = result.checks.map((check, index) => ({ check, index })), open = checks.filter(({ check }) => check.status !== "pass").sort((a, b) => Number(b.check.status === "fail") - Number(a.check.status === "fail")), passed = checks.filter(({ check }) => check.status === "pass");
  const list = (items: typeof checks) => <ol className="space-y-3">{items.map(({ check, index }) => <CheckDetail key={index} check={check} index={index} result={result} />)}</ol>;
  const { output } = result.snapshot, answer = result.case.expectedAnswer;
  return <>
    {row.runs.length > 1 && <section aria-label="All runs"><h4>{row.runs.filter(status => status === "pass").length} of {row.runs.length} runs passed, needs {row.needed}</h4>
      <p className="flex flex-wrap gap-3">{row.runs.map((status, index) => <span key={index} className="inline-flex gap-1"><span className="evaluation-meta">Run {index + 1}</span><Outcome status={status ?? "inconclusive"} text={status ? undefined : "No run"} /></span>)}</p></section>}
    {result.inputMatch !== "match" && <section className="space-y-2"><p className="text-rp-warning">{result.inputMatch === "mismatch" ? "Input mismatch: candidate and reference inputs differ. No model judge was called for this case." : "Input unavailable: exact comparison is impossible. No model judge was called for this case."}</p>
      <details><summary>Compare the case input with the run input</summary><dl className="space-y-2"><div><dt className="font-medium">Case input</dt><dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{result.case.input ?? "Unavailable"}</dd></div><div><dt className="font-medium">Run input</dt><dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{result.snapshot.input ?? "Unavailable"}</dd></div></dl></details></section>}
    {!!open.length && list(open)}
    {!!passed.length && (open.length ? <details><summary>{passed.length === 1 ? "1 check passed" : `${passed.length} checks passed`}</summary>{list(passed)}</details> : list(passed))}
    <section aria-label="Response" className="space-y-2"><h4>Response</h4><pre className="max-h-64 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{output.value === null ? "Response unavailable" : output.value || "(Empty response)"}</pre>
      {answer && <><h4>Expected answer</h4><pre className="max-h-40 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{answer}</pre></>}</section>
    <section aria-label="Tool path" className="space-y-2"><h4>Tool path{!result.snapshot.toolsComplete && " · partial capture"}</h4><ToolPath result={result} /></section>
    {result.inputMatch === "match" && result.snapshot.runId === result.runId && <CaseOutcomes runId={result.runId} capturedAt={result.snapshot.capturedAt} />}
    {children}
    <details><summary>Candidate run details</summary><SnapshotPreview snapshot={result.snapshot} title="Candidate run details" /></details>
    <p className="flex flex-wrap gap-x-5"><Link to={`/runs/${encodeURIComponent(result.runId)}`}>Open run <ArrowUpRight aria-hidden="true" className="inline size-3" /></Link>
      {edit}{version > 0 && <Link to={datasetPath(datasetId, version)}>Revision {version}</Link>}</p>
  </>;
}

/** Beside the table on a wide screen. On a narrower one it covers the page, holds focus and closes with Escape. */
export function CasePanel({ row, group, position, datasetId, version, onClose, onMove, children }: {
  row: CaseRow; group: CheckGroup | ""; position: { index: number; total: number }; datasetId: string; version: number;
  onClose: () => void; onMove: (step: 1 | -1) => void; children?: ReactNode;
}) {
  const compact = useIsCompactWorkspace(), body = useRef<HTMLElement>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const root = body.current, target = group ? root?.querySelector<HTMLElement>(`[data-group="${group}"]`) : null, heading = root?.querySelector("h3");
      if (!root || !heading || root.contains(document.activeElement) && !target) return;
      (target ?? heading).tabIndex = -1;
      (target ?? heading).focus({ preventScroll: true });
      if (target) target.scrollIntoView({ block: "nearest" });
      else root.scrollTop = 0;
    });
    return () => cancelAnimationFrame(frame);
  }, [row.caseId, group]);
  const content = <article ref={body} aria-label={`${row.caseName}: ${row.status}`} className="case-panel-body">
    <header className="flex items-start justify-between gap-2">
      <div className="min-w-0 space-y-1"><h3 className="[overflow-wrap:anywhere]">{row.caseName}</h3><Outcome status={row.status} /></div>
      <div className="flex shrink-0 items-center gap-1">
        <span className="evaluation-meta mr-1 tabular-nums">{position.index + 1} of {position.total}</span>
        <Button variant="ghost" size="icon-sm" aria-label="Previous case" disabled={position.index <= 0} onClick={() => onMove(-1)}><ChevronLeft aria-hidden="true" /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Next case" disabled={position.index + 1 >= position.total} onClick={() => onMove(1)}><ChevronRight aria-hidden="true" /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Close case" onClick={onClose}><X aria-hidden="true" /></Button>
      </div>
    </header>
    <Details row={row} datasetId={datasetId} version={version}>{children}</Details>
  </article>;
  if (!compact) return <aside aria-label="Case details" className="case-panel">{content}</aside>;
  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent hideClose title="Case details" aria-describedby={undefined} className="case-sheet evaluation-workspace" onOpenAutoFocus={event => event.preventDefault()} onCloseAutoFocus={event => event.preventDefault()}>{content}</DialogContent>
  </Dialog>;
}
