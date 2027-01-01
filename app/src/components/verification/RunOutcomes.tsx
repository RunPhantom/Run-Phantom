import { useState, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ArrowUpRight, ClipboardCheck, RefreshCw } from "lucide-react";
import { verificationApi } from "../../api/verification";
import type { RunOutcomeCheck } from "../../../../src/verification/run-outcome-types";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogTrigger } from "../ui/dialog";
import { Select } from "../ui/input";
import { fullTime } from "../../utils/dates";

const phase = { response: "Response", acceptance: "Acceptance", final: "Final state" };
const label = { pass: "Contract matched", fail: "Contract failed", inconclusive: "Unconfirmed" };
const tone = { pass: "success", fail: "danger", inconclusive: "warning" } as const;
const touch = "[@media(pointer:coarse)]:min-h-11";

function EvidenceRow({ check, capturedAt, reportsUrl }: { check: RunOutcomeCheck; capturedAt?: number; reportsUrl: string }) {
  return <li className="min-w-0 space-y-3 rounded-md border border-rp-line p-3.5 [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="min-w-0 text-sm font-semibold">{check.operationId}</h3>
      <Badge tone={tone[check.status]}>{label[check.status]}</Badge>
    </div>
    <p className="text-13 text-rp-ink-muted">{phase[check.phase]} · <code>{check.path || "Whole response"}</code>{check.httpStatus && ` · HTTP ${check.httpStatus}`}</p>
    <dl className="grid grid-cols-2 gap-3 rounded-sm bg-rp-canvas-blue p-3 text-13">
      <div className="min-w-0"><dt className="text-xs text-rp-ink-muted">Expected</dt><dd className="mt-1 font-mono">{check.expected ?? "Withheld"}</dd></div>
      <div className="min-w-0"><dt className="text-xs text-rp-ink-muted">App reported</dt><dd className="mt-1 font-mono">{check.observed ?? (check.status === "inconclusive" ? "Unavailable" : "Withheld")}</dd></div>
    </dl>
    {check.conflicting && <p className="text-13 font-medium text-rp-warning">Another report for this operation contradicts this result.</p>}
    {check.status !== "pass" && <p className="text-13 leading-relaxed text-rp-ink-muted">{check.reason}</p>}
    <div className="text-xs leading-relaxed text-rp-ink-muted">
      <p>{check.origin} · {fullTime(check.createdAt)}</p>
      {capturedAt !== undefined && check.createdAt > capturedAt && <p>Checked after the experiment snapshot.</p>}
    </div>
    <Button asChild size="sm" variant="outline" className={touch}>
      <Link to={`${reportsUrl}&reportId=${encodeURIComponent(check.reportId)}`} aria-label={`View report for ${check.operationId}`}>
        View report<ArrowUpRight aria-hidden="true" />
      </Link>
    </Button>
  </li>;
}

function OutcomeHistory({ runId, capturedAt }: { runId: string; capturedAt?: number }) {
  const [operation, setOperation] = useState("");
  const query = useQuery({
    queryKey: ["verification", "outcomes", runId],
    queryFn: ({ signal }) => verificationApi.outcomes(runId, signal),
    retry: false, gcTime: 0, refetchOnMount: "always",
  });
  const result = query.data;
  if (query.isFetching && !result) return <p role="status" className="mt-5 text-13 text-rp-ink-muted">Checking linked reports…</p>;
  if (query.isError || !result || result.runId !== runId) return <div className="mt-5 space-y-3">
    <p role="alert" className="text-13 text-rp-danger">Could not check this run’s reports. The run may have been removed.</p>
    <Button className={touch} size="sm" variant="outline" onClick={() => void query.refetch()}>Retry</Button>
  </div>;
  const operations = [...new Set(result.checks.map(check => check.operationId))];
  const visible = operation ? result.checks.filter(item => item.operationId === operation) : result.checks;
  const verificationUrl = `/verification?runId=${encodeURIComponent(runId)}`;
  const reportsUrl = `${verificationUrl}&section=reports`;
  return <div className="mt-4 space-y-4 text-13">
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-rp-line pt-3">
      <p role="status">{result.hasOlderReports ? "Newest " : ""}{result.reportsInspected} standalone {result.reportsInspected === 1 ? "report" : "reports"} checked</p>
      <Button className={touch} variant="ghost" size="sm" aria-busy={query.isFetching}
        onClick={() => { if (!query.isFetching) void query.refetch(); }}>
        <RefreshCw aria-hidden="true" />{query.isFetching ? "Checking…" : "Refresh"}
      </Button>
    </div>
    {result.unavailable > 0 && <p className="text-rp-warning">Could not read {result.unavailable} of these reports. Review the original evidence.</p>}
    {(operations.length > 1 || operation) && <label className="block">
      <span className="rp-field-label">Operation</span>
      <Select className={`mt-1.5 ${touch}`} value={operation} onChange={event => setOperation(event.target.value)}>
        <option value="">All operations</option>
        {operation && !operations.includes(operation) && <option value={operation}>Selected operation unavailable</option>}
        {operations.map(id => <option key={id} value={id}>{id}</option>)}
      </Select>
    </label>}
    {visible.length ? <ul className="space-y-3">{visible.map(check => <EvidenceRow key={check.reportId} check={check} capturedAt={capturedAt} reportsUrl={reportsUrl} />)}</ul>
      : operation ? <p className="text-rp-ink-muted">This operation has left the recent reports. Select all operations to see the latest checks.</p>
      : <div className="space-y-1 rounded-md border border-dashed border-rp-line p-4">
        <p className="font-medium">No matching business checks in these reports.</p>
        <p className="leading-relaxed text-rp-ink-muted">Pair the app with <strong>Capture response evidence</strong> enabled, then run a <strong>Business response contract</strong> for the operation you want to check.</p>
      </div>}
    {(!result.checks.length || result.unavailable > 0 || result.hasOlderReports) && <Button asChild size="sm" variant="outline" className={touch}>
      {result.unavailable > 0 || result.hasOlderReports
        ? <Link to={reportsUrl}>Open verification reports<ArrowUpRight aria-hidden="true" /></Link>
        : <Link to={`${verificationUrl}&section=pair`}>Pair app for this run<ArrowUpRight aria-hidden="true" /></Link>}
    </Button>}
  </div>;
}

export function OutcomeDialogContent({ runId, capturedAt, returnFocus }: {
  runId: string; capturedAt?: number; returnFocus?: RefObject<HTMLButtonElement | null>;
}) {
  return <DialogContent title="Outcome evidence" className="max-w-xl max-sm:p-4 [@media(pointer:coarse)]:[&>button]:size-11"
    description="Compare the app’s response with the expected value. These checks cannot confirm final settlement or change an evaluation score."
    onCloseAutoFocus={event => { if (returnFocus?.current) { event.preventDefault(); returnFocus.current.focus(); } }}>
    <OutcomeHistory key={runId} runId={runId} capturedAt={capturedAt} />
  </DialogContent>;
}

export function CaseOutcomes({ runId, capturedAt }: { runId: string; capturedAt: number }) {
  return <Dialog>
    <DialogTrigger asChild><Button type="button" className={touch} size="sm" variant="outline"><ClipboardCheck aria-hidden="true" />Outcome evidence</Button></DialogTrigger>
    <OutcomeDialogContent runId={runId} capturedAt={capturedAt} />
  </Dialog>;
}
