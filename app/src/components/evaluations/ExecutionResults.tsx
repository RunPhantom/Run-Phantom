import { OUTCOME_WORDS } from "./outcome";
import { useEffect, useId, useRef } from "react";
import { Link } from "react-router-dom";
import { Download, RefreshCw, Square } from "lucide-react";
import type { DatasetExecution, AttemptStatus } from "../../../../src/evaluations/execution-protocol";
import { fmt, plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { checkSentence } from "./check-text";
import { judgeUsd } from "./JudgeCost";
import { fullTime } from "../../utils/dates";

const attemptLabels: Record<AttemptStatus, string> = {
  not_started: "Not started", running: "Request running", transport_success: "Response received",
  failed: "Request failed", timed_out: "Timed out", cancelled: "Cancelled", interrupted: "Interrupted", unavailable: "Unavailable",
};

export function ExecutionResults({ execution, running, busy, focusOnStart, onAction, onUseCaptures }: {
  execution: DatasetExecution; running: boolean; busy: boolean; focusOnStart: boolean; onAction: (action: "refresh" | "cancel" | "download") => void;
  onUseCaptures?: () => void;
}) {
  const progress = useRef<HTMLParagraphElement>(null);
  const reviewHint = useId();
  useEffect(() => { if (focusOnStart) progress.current?.focus(); }, [focusOnStart]);
  const { cases, dataset, request, status, createdAt, completedAt } = execution;
  const responses = cases.filter(item => item.attempts.some(attempt => attempt.status === "transport_success")).length;
  const passed = cases.filter(item => item.grading.status === "pass").length;
  const failed = cases.filter(item => item.grading.status === "fail").length;

  return <section aria-label="Dataset execution results" className="space-y-4 rounded-md border border-rp-line bg-rp-surface p-3 sm:p-4">
    <div className="space-y-1">
      <p role="status" ref={progress} tabIndex={-1} className="scroll-mt-12 font-semibold">Execution {status} · {request.endpointName} · {plural(cases.length, "case")} · revision {dataset.version}</p>
      <p className="evaluation-meta">{fullTime(createdAt)}{completedAt !== null && ` · ${fmt(completedAt - createdAt)}`} · {execution.id}</p>
      {running ? <p aria-live="polite">{responses} of {cases.length} cases received a response. Checks finish after all requests settle.</p>
        : <p className="flex flex-wrap gap-2">
          <span className="evaluation-outcome" data-outcome="pass">{passed} passed</span>
          <span className="evaluation-outcome" data-outcome="fail">{failed} failed</span>
          <span className="evaluation-outcome" data-outcome="inconclusive">{cases.length - passed - failed} could not be checked</span>
        </p>}
    </div>
    <div className="flex flex-wrap gap-2">
      {/* Keep keyboard focus on the dialog trigger while rechecking the proposed captures. */}
      {onUseCaptures && <Button size="sm" aria-describedby={reviewHint} aria-disabled={busy} className="aria-disabled:opacity-50"
        onClick={() => { if (!busy) onUseCaptures(); }}>Use captures in experiment</Button>}
      <Button size="sm" variant="outline" disabled={busy} onClick={() => onAction("refresh")}><RefreshCw aria-hidden="true" />Refresh execution</Button>
      {running && <Button size="sm" variant="destructive-outline" disabled={busy} onClick={() => onAction("cancel")}><Square aria-hidden="true" />Cancel remaining work</Button>}
      <Button size="sm" variant="outline" disabled={busy} onClick={() => onAction("download")}><Download aria-hidden="true" />Download execution JSON</Button>
    </div>
    <p className="evaluation-meta">{onUseCaptures && <span id={reviewHint}>Review each candidate before you start the experiment. </span>}The download includes saved case inputs, checks and attempt details.{running && " Cancelling cannot undo actions already taken."}</p>
    <ol className="space-y-4">
      {cases.map(item => <li key={item.case.id} className="space-y-2 border-t border-rp-line-muted pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">{item.case.name}</h3>
          <span className="evaluation-outcome" data-outcome={running ? "pending" : item.grading.status}>{running ? "Waiting" : OUTCOME_WORDS[item.grading.status]}</span>
        </div>
        <p className="text-rp-ink-soft">{item.grading.reason}</p>
        <ol className="space-y-1">
          {item.attempts.map(attempt => <li key={attempt.id}>
            <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
              <p>Attempt {attempt.index + 1}: {attemptLabels[attempt.status]}</p>
              <p className="text-rp-ink-soft">Actual cost: {attempt.actualCostUsd === null ? "Unavailable" : `${judgeUsd(attempt.actualCostUsd)} USD`}</p>
            </div>
            <p className="evaluation-meta">{attempt.sideEffects === "not_dispatched" ? "No dispatch" : "External side effects may have occurred"}</p>
            {attempt.runId && <Link className="inline-flex min-h-10 items-center font-medium text-rp-blue hover:underline" to={`/runs/${encodeURIComponent(attempt.runId)}`}>Open newly captured run</Link>}
          </li>)}
        </ol>
        <div className="grid gap-x-5 sm:grid-cols-2">
          <details className="min-w-0"><summary className="cursor-pointer">Frozen case input</summary>
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words">{item.case.input ?? "Unavailable"}</pre>
          </details>
          <details className="min-w-0"><summary className="cursor-pointer">Checks and attempts</summary>
            <ol className="space-y-2">
              {item.grading.checks.map((check, index) => <li key={index}>
                <p className="font-medium">{OUTCOME_WORDS[check.status]} · {item.case.rules[index] ? checkSentence(item.case.rules[index]) : check.evaluatorVersion}</p>
                <p>{check.reason}</p>
                {(check.redacted || check.truncated) && <p className="text-rp-warning">{check.redacted && "Sensitive values were redacted. "}{check.truncated && "Some evidence was truncated."}</p>}
                {check.expected != null && <p>Expected <code>{JSON.stringify(check.expected)}</code></p>}
                {check.actual != null && <p>Observed <code>{JSON.stringify(check.actual)}</code></p>}
              </li>)}
              {item.attempts.map(attempt => <li key={attempt.id}>
                <p>{attempt.reason}</p><p className="evaluation-meta">Attempt identity: {attempt.id}</p>
              </li>)}
            </ol>
          </details>
        </div>
      </li>)}
    </ol>
  </section>;
}
