import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Activity, ArrowRight, ChevronDown, Radio, Square } from "lucide-react";
import type { MonitorRequest } from "../../../../src/evaluations/monitor-protocol";
import type { DatasetRevision } from "../../api/evaluations";
import { useRunPhantomConnected, useRunPhantomEvent } from "../../hooks/use-runphantom-ws";
import { runPath, traceSpanPath } from "../../utils/navigation";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Select } from "./field";
import { startMonitor, type DisplayRow } from "./monitor-session";

export function RegressionMonitor({ revision }: { revision: DatasetRevision }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <section aria-label="Regression monitor" className="min-w-0 rounded-md border border-rp-line">
    <button type="button" aria-controls={id} aria-expanded={open} onClick={() => setOpen(!open)}
      className="flex w-full items-center gap-2 rounded-md px-4 py-2.5 text-left text-13 font-medium hover:bg-rp-row-hover focus-visible:outline-rp-blue">
      <Activity className="size-4 text-rp-blue" aria-hidden="true" />
      Regression monitor
      <ChevronDown aria-hidden="true" className={`ml-auto size-4 text-rp-ink-muted transition-transform duration-fast motion-reduce:transition-none ${open ? "rotate-180" : ""}`} />
    </button>
    <div id={id} hidden={!open}>{open && <MonitorPanel revision={revision} />}</div>
  </section>;
}

function MonitorPanel({ revision }: { revision: DatasetRevision }) {
  const connected = useRunPhantomConnected();
  const session = useRef<ReturnType<typeof startMonitor> | null>(null);
  const [sample, setSample] = useState<MonitorRequest["samplePercent"]>(100);
  const [rows, setRows] = useState<DisplayRow[] | null>(null);
  const [watching, setWatching] = useState(false);
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const hint = useId();
  const stop = useCallback((message = "", failed = false) => {
    session.current?.stop();
    session.current = null;
    setWatching(false);
    setChecking(false);
    setRows(null);
    setError(failed ? message : "");
    setNotice(failed ? "" : message);
  }, []);

  useRunPhantomEvent<{ runIds?: unknown; promptOnly?: boolean } | undefined>("spans", data => session.current?.receive(data?.promptOnly ? undefined : data?.runIds));
  useRunPhantomEvent("clear", () => stop("Run history cleared."));
  useLayoutEffect(() => {
    if (!connected && session.current) stop("The daemon disconnected. Choose a new preview or watch after reconnecting.");
  }, [connected, stop]);
  useLayoutEffect(() => {
    const leave = () => { if (session.current) stop("Results cleared when you left this tab."); };
    const visibility = () => { if (document.hidden) leave(); };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", leave);
      session.current?.stop();
    };
  }, [stop]);

  function start(watch: boolean) {
    if (!connected || document.hidden) return;
    stop();
    setChecking(true);
    setWatching(watch);
    session.current = startMonitor({ datasetId: revision.datasetId, version: revision.version, samplePercent: sample }, watch, {
      publish: next => { setChecking(false); setRows(next); },
      fail: message => stop(message, true),
    });
  }

  const passed = rows?.filter(row => row.status === "pass").length ?? 0;
  const failed = rows?.filter(row => row.status === "fail").length ?? 0;
  return <div className="space-y-3 border-t border-rp-line-muted px-4 py-3">
    <p className="text-13 text-rp-ink-soft" id={hint}>Check up to 8 recent runs with the same input as a saved case. Only local rules run. No model calls or saved experiments.</p>
    <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
      <label className="flex items-center justify-between gap-3 text-13 font-medium">
        Sample
        <Select className="w-24" value={sample} onChange={event => {
          stop(watching ? "Sampling changed. Start watching again to use the new sample." : "");
          setSample(Number(event.target.value) as MonitorRequest["samplePercent"]);
        }}>
          {[100, 50, 25, 10].map(value => <option key={value} value={value}>{value}%</option>)}
        </Select>
      </label>
      <Button variant="outline" disabled={checking || watching || !connected} onClick={() => start(false)}>Preview recent runs</Button>
      <Button variant={watching ? "destructive-outline" : "outline"} aria-describedby={hint}
        disabled={!watching && (checking || !connected)} onClick={() => watching ? stop("Watching stopped. Results cleared.") : start(true)}>
        {watching ? <><Square aria-hidden="true" />Stop watching</> : <><Radio aria-hidden="true" />Watch new runs</>}
      </Button>
    </div>
    {error && <p role="alert" className="text-13 text-rp-danger">{error}</p>}
    <p role="status" className="evaluation-meta">
      {!connected ? "Connect to the local daemon to check runs." : notice || <>
        {watching && <strong className="text-rp-success">Watching · </strong>}
        {checking ? "Checking recent runs…" : rows ? rows.length
          ? `${passed} passed · ${failed} failed · ${rows.length - passed - failed} without a verdict`
          : "No recent runs to check." : "Watching stops when you close this panel or leave this tab."}
      </>}
    </p>
    {!!rows?.length && <ul aria-label="Recent checks" className="divide-y divide-rp-line-muted border-t border-rp-line-muted">
      {rows.map(row => <Result key={row.runId} row={row} revision={revision} />)}
    </ul>}
  </div>;
}

const labels = { pass: "Pass", fail: "Fail", inconclusive: "Could not check", sampled_out: "Not sampled", unmatched: "No match", incomplete: "Incomplete" };
function Result({ row, revision }: { row: DisplayRow; revision: DatasetRevision }) {
  const { runId, status } = row;
  const item = row.status === "incomplete" ? null : revision.cases.find(entry => entry.id === row.caseId);
  const href = row.status !== "incomplete" && row.sourceSpanId ? traceSpanPath("/runs", runId, row.sourceSpanId) : runPath(runId);
  return <li className="grid items-center gap-1 py-3 sm:grid-cols-[108px_minmax(0,1fr)_auto] sm:gap-3">
    <Badge tone={status === "pass" ? "success" : status === "fail" ? "danger" : status === "inconclusive" ? "warning" : "neutral"}>{labels[status]}</Badge>
    <div className="min-w-0 space-y-1">
      <div className="flex flex-wrap items-baseline gap-x-2 text-13">
        {item && <span className="min-w-0 break-words font-medium">{item.name}</span>}
        <code title={runId} className="text-xs text-rp-ink-muted">{runId.length > 16 ? `…${runId.slice(-12)}` : runId}</code>
      </div>
      <p className="evaluation-meta">{row.status === "incomplete" ? "The capture has no confirmed finish." : <>
        {row.total > 0 && `${row.checked}/${row.total} checked · `}{row.reason}
      </>}</p>
    </div>
    <div className="flex flex-wrap items-center gap-x-5 text-13 font-medium">
      <Link aria-label={`Open trace for ${runId}`} className="inline-flex min-h-11 items-center text-rp-blue hover:underline" to={href}>Open trace</Link>
      {status === "fail" && <Link aria-label={`Review run ${runId}`} to={`/review-queues?runId=${encodeURIComponent(runId)}`}
        className="inline-flex min-h-11 items-center gap-1 text-rp-blue hover:underline">Review<ArrowRight aria-hidden="true" className="size-3.5" /></Link>}
    </div>
  </li>;
}
