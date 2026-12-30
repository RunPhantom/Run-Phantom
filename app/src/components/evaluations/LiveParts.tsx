import type { ReactNode } from "react";
import { Link, NavLink } from "react-router-dom";
import { Check, CircleHelp, X } from "lucide-react";
import type { StandingRun, StandingTrendDetail } from "../../api/evaluations-f";
import { LIVE_PATH, NEW_CASE_PATH, withQuery } from "../../pages/evaluations/legacy-path";
import { ChartFrame, StackedBars } from "../charts";
import { count, fullTime, liveRunPath, PATTERNS_PATH, runStatusWords, shortTime, trendParts, trendTotals } from "./live-model";

export function LiveNavigation() {
  return <nav aria-label="Live checks" className="evaluation-subnavigation">
    <NavLink end to={LIVE_PATH}>Checks on every run</NavLink>
    <NavLink to={PATTERNS_PATH}>Repeated errors</NavLink>
  </nav>;
}

export const When = ({ at, className }: { at: number; className?: string }) => <time dateTime={new Date(at).toISOString()} title={fullTime(at)} className={className}>{shortTime(at)}</time>;

/** What to do about a failing run. The same two steps everywhere, in the same order. */
export function RunActions({ runId, runName }: { runId: string; runName: string }) {
  return <span className="live-run-actions">
    <Link to={withQuery(NEW_CASE_PATH, { runId })} aria-label={`Create regression case from ${runName}`}>Create regression case</Link>
    <Link to={withQuery("/review-queues", { runId })} aria-label={`Send ${runName} to review`}>Send to review</Link>
  </span>;
}

const ICONS = { pass: Check, fail: X, inconclusive: CircleHelp } as const;
export function RunRow({ run, reasons, question, onlyFailures = false, review = false }: { review?: boolean; question?: string | null; run: Pick<StandingRun, "runId" | "runName" | "status" | "notFinished" | "startedAt">; reasons: ReactNode; onlyFailures?: boolean }) {
  const Icon = ICONS[run.status];
  return <li className="live-run" data-plain={onlyFailures || undefined}>
    {!onlyFailures && <span className="live-run-status" data-status={run.status}><Icon aria-hidden="true" />{runStatusWords(run)}</span>}
    <div className="live-run-body">
      <p><Link to={liveRunPath(run.runId, review)} className="live-run-name">{run.runName}</Link>{question && <span className="live-run-question">{question}</span>}<When at={run.startedAt} className="evaluation-meta" /></p>
      {reasons}
    </div>
    {run.status === "fail" && <RunActions runId={run.runId} runName={run.runName} />}
  </li>;
}

const SERIES = [
  { id: "fail", label: "Failed", color: "var(--rp-chart-fail)" }, { id: "pass", label: "Passed", color: "var(--rp-chart-ok)" },
  { id: "unknown", label: "Could not check", color: "var(--rp-chart-warn)" }, { id: "missed", label: "Missed", color: "var(--rp-chart-history)" },
] as const;
const dayTitle = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short" });
export function LiveTrendChart({ trend, name }: { trend: StandingTrendDetail; name: string }) {
  const totals = trendTotals(trend), restarted = trend.changedAt === null ? null : trend.days.filter(day => day.start <= trend.changedAt!).length - 1;
  const values = trend.days.map(day => [day.fail, day.pass, day.inconclusive, day.missed]);
  const shown = SERIES.map((series, index) => ({ series, index })).filter(({ index }) => index < 2 || values.some(day => day[index] > 0));
  const title = (index: number) => dayTitle.format(trend.days[index].start + 43_200_000);
  const summary = `${name}, last ${trend.days.length} days: ${trendParts(totals).map(part => part.text).join(", ")}.`;
  return <ChartFrame interactive summary={summary} legend={shown.map(({ series }) => ({ label: series.label, color: series.color }))}
    table={{ caption: summary, columns: ["Day", ...shown.map(({ series }) => series.label)], rows: values.map((day, index) => [title(index), ...shown.map(({ index: at }) => count(day[at]))]) }}>
    <StackedBars label={summary} height={132} series={shown.map(({ series }) => series)} emptyLabel="No runs checked yet" axisLabels={index => index === trend.days.length - 1 ? "Today" : title(index)}
      buckets={values.map((day, index) => ({ key: trend.days[index].day, title: title(index), values: shown.map(({ index: at }) => day[at]), ...(index === restarted ? { notes: ["Counting started again on this day"] } : {}) }))} />
  </ChartFrame>;
}
