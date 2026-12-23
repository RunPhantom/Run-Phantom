import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Link, NavigationType, useLocation, useNavigationType } from "react-router-dom";
import { ArrowUpRight, ChevronLeft, ChevronRight, X } from "lucide-react";
import type { CaseResult, Rule, RuleResult, Status } from "../../../../src/evaluations/protocol";
import { useIsCompactWorkspace } from "../../hooks/use-mobile";
import { Button } from "../ui/button";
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

const readsArguments = (rule: Rule | undefined) => rule?.kind === "toolArgument" || rule?.kind === "calls" || (rule?.kind === "value" || rule?.kind === "shape") && (rule.from.in === "toolArgument" || rule.from.in === "toolResult");
const toolOf = (rule: Rule) => rule.kind === "toolArgument" ? `${rule.name} argument check` : (rule.kind === "value" || rule.kind === "shape") && rule.from.in !== "response" && rule.from.in !== "responseJson" ? `${rule.from.tool} ${rule.from.in === "toolArgument" ? "argument" : "result"} check` : "Tool path check";

/** One check with everything that is known about its answer. A comparison is often shared, so there it names no tool argument or result. */
export function CheckDetail({ check, result, index, before = null, shared = false }: { check: RuleResult; result: CaseResult; index: number; before?: Status | null; shared?: boolean }) {
  const rule = result.case.rules[index], hidden = shared && readsArguments(rule), step = (spanId: string) => result.snapshot.tools.find(tool => tool.spanId === spanId)?.name;
  return <li className="case-check" data-group={checkGroup(rule)} data-outcome={check.status}>
    <div className="flex items-start justify-between gap-3">
      <p className="min-w-0 font-medium [overflow-wrap:anywhere]">{!rule ? "Retained check" : hidden ? toolOf(rule) : ruleLabel(rule)}</p>
      <span className="case-check-verdict">{before && before !== check.status && <><Outcome status={before} /><span aria-hidden="true">→</span><span className="sr-only">then</span></>}<Outcome status={check.status} /></span>
    </div>
    <p className="text-rp-ink-muted [overflow-wrap:anywhere]">{check.reason}</p>
    {check.requirements && <ul className="space-y-1">{check.requirements.map(({ id, met, note, spanId }) => <li key={id} className="[overflow-wrap:anywhere]">
      <strong>{MET[met]}:</strong> {rule?.kind === "rubric" ? rule.requirements?.find(item => item.id === id)?.text ?? id : id}{note && <span className="text-rp-ink-muted"> {note}</span>}
      {spanId && <> <Link to={stepPath(result.runId, spanId)}>See {step(spanId) ?? "the cited step"}</Link></>}</li>)}</ul>}
    {check.source === "llm" && <><p aria-label="Model judge score">Score: {measurement(check.score)}</p>
      {check.reusedFrom ? <p>Kept from <Link to={`/evaluations/experiments/${encodeURIComponent(check.reusedFrom.experimentId)}`}>an earlier experiment</Link>, judged {new Date(check.reusedFrom.judgedAt).toLocaleString()}.</p> : <JudgeUsageLine usage={check.usage} />}</>}
    {(check.redacted || check.truncated) && <p className="text-rp-warning">{check.redacted ? "Sensitive values were redacted. " : ""}{check.truncated ? "Some expected or actual text was cut short." : ""}</p>}
    {!hidden && <details><summary title={`Evaluator ${check.evaluatorVersion}`}>Expected and actual values</summary><dl className="space-y-2">
      <div><dt className="font-medium">Expected</dt><dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{shown(check.expected)}</dd></div>
      <div><dt className="font-medium">Actual</dt><dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{shown(check.actual)}</dd></div></dl></details>}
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
  if (!result) return <><p>{row.detail ?? NO_RUN[row.missing ?? "noRun"]}</p><p>{edit}</p></>;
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

/** Offsets by history entry and case, so Back from a run returns to the same check. They last until the tab reloads. */
const places = new Map<string, number>();
const RESTORE_MS = 2000;

/** One element for both layouts. Moving it keeps notes, open details and dialogs that a second render would lose. */
function useCaseHost(compact: boolean, onClose: () => void) {
  const slot = useRef<HTMLDivElement>(null), [host] = useState(() => document.createElement("div")), close = useRef(onClose);
  useEffect(() => { close.current = onClose; });
  useLayoutEffect(() => {
    const focused = document.activeElement, held = focused instanceof HTMLElement && host.contains(focused) ? focused : null, top = host.querySelector("article")?.scrollTop ?? 0;
    host.className = compact ? "case-sheet evaluation-workspace" : "case-panel";
    host.setAttribute("role", compact ? "dialog" : "complementary");
    host.setAttribute("aria-label", "Case details");
    if (compact) host.setAttribute("aria-modal", "true"); else host.removeAttribute("aria-modal");
    const app = document.getElementById("root"), scrim = document.createElement("div");
    if (compact) {
      scrim.className = "case-scrim";
      scrim.addEventListener("click", () => close.current());
      document.body.append(scrim, host);
      app?.setAttribute("inert", "");
    } else slot.current?.append(host);
    host.querySelector("article")?.scrollTo({ top });
    held?.focus({ preventScroll: true });
    return () => { scrim.remove(); app?.removeAttribute("inert"); };
  }, [compact, host]);
  useLayoutEffect(() => () => host.remove(), [host]);
  return { slot, host };
}

/** Beside the table on a wide screen. On a narrower one it covers the page, holds focus and closes with Escape. */
export function CasePanel({ row, group, position, datasetId, version, onClose, onMove, children }: {
  row: CaseRow; group: CheckGroup | ""; position: { index: number; total: number }; datasetId: string; version: number;
  onClose: () => void; onMove: (step: 1 | -1) => void; children?: ReactNode;
}) {
  const compact = useIsCompactWorkspace(), body = useRef<HTMLElement>(null), { slot, host } = useCaseHost(compact, onClose);
  const { key } = useLocation(), arrival = useNavigationType(), place = `${key} ${row.caseId}`, first = useRef(true);
  useEffect(() => {
    const root = body.current, heading = root?.querySelector("h3"), saved = first.current && arrival === NavigationType.Pop ? places.get(place) : undefined;
    first.current = false;
    if (!root || !heading) return;
    let frame = 0;
    const deadline = performance.now() + RESTORE_MS;
    // The runs and reviews of a case load after it, so wait until the panel is tall enough.
    const restore = () => {
      if (saved === undefined || root.scrollTop) return;
      if (root.scrollHeight - root.clientHeight >= saved) root.scrollTop = saved;
      else if (performance.now() < deadline) frame = requestAnimationFrame(restore);
    };
    frame = requestAnimationFrame(() => {
      const target = group && saved === undefined ? root.querySelector<HTMLElement>(`[data-group="${group}"]`) : null;
      if (root.contains(document.activeElement) && !target) return;
      (target ?? heading).tabIndex = -1;
      (target ?? heading).focus({ preventScroll: true });
      if (target) target.scrollIntoView({ block: "nearest" });
      else if (saved === undefined) root.scrollTop = 0;
      else restore();
    });
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Only another case or group moves the reader.
  }, [row.caseId, group]);
  useEffect(() => {
    const root = body.current, record = () => { if (root) places.set(place, root.scrollTop); };
    root?.addEventListener("scroll", record, { passive: true });
    return () => root?.removeEventListener("scroll", record);
  }, [place]);
  const keep = (event: KeyboardEvent<HTMLElement>) => {
    // Escape inside a dialog that this case opened belongs to that dialog.
    if (compact && event.key === "Escape" && !event.defaultPrevented && host.contains(event.target as Node)) { event.preventDefault(); onClose(); }
  };
  return <><div ref={slot} className="case-slot" hidden={compact} />{createPortal(<article ref={body} onKeyDown={keep} aria-label={`${row.caseName}: ${row.status}`} className="case-panel-body">
    <header className="flex items-start justify-between gap-4">
      <div className="min-w-0 space-y-2"><h3 className="[overflow-wrap:anywhere]">{row.caseName}</h3><Outcome status={row.status} /></div>
      <div className="flex shrink-0 items-center gap-1">
        <span className="evaluation-meta mr-1 tabular-nums">{position.index + 1} of {position.total}</span>
        <Button variant="ghost" size="icon-sm" aria-label="Previous case" disabled={position.index <= 0} onClick={() => onMove(-1)}><ChevronLeft aria-hidden="true" /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Next case" disabled={position.index + 1 >= position.total} onClick={() => onMove(1)}><ChevronRight aria-hidden="true" /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Close case" onClick={onClose}><X aria-hidden="true" /></Button>
      </div>
    </header>
    <Details row={row} datasetId={datasetId} version={version}>{children}</Details>
  </article>, host)}</>;
}
