import { useRef } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { DatasetHistory } from "../../api/evaluations-c";
import type { SnapshotMetrics, Status } from "../../../../src/evaluations/protocol";
import { fmtCost } from "../../utils/costs";
import { measurement } from "./SnapshotPreview";
import { Outcome } from "./outcome";
import { cellText, CHECK_GROUPS, GROUP_LABELS, groupCell, type CaseRow, type CheckGroup, type Sort, type SortKey } from "./results-model";
import { moment } from "../../utils/dates";

export type MatrixView = "checks" | "repeats" | "history";
export const rowId = (caseId: string) => `case-row-${caseId}`;
const MISSING = { newCase: "New case, no run", noRun: "No run", notSelected: "Not run" };

/** Before its check ran, a result says "Pending evaluation". While the experiment runs, that is waiting and not unknown. */
export const isWaiting = ({ result }: CaseRow) => !!result?.checks.some(check => check.reason === "Pending evaluation");

/** Rows hold ordinary buttons, so this stays a plain table and not a grid. */
export function ResultsMatrix({ rows, view, running, selected, reviews, history, passes, sort, onSort, onOpen }: {
  rows: CaseRow[]; view: MatrixView; running: boolean; selected: string; reviews: ReadonlyMap<string, "pass" | "fail">; history: DatasetHistory | undefined; passes: number;
  sort: Sort | null; onSort: (key: SortKey) => void; onOpen: (caseId: string, group?: CheckGroup) => void;
}) {
  const body = useRef<HTMLTableSectionElement>(null);
  const groups = CHECK_GROUPS.filter(group => rows.some(({ result }) => result && groupCell(result, group)));
  const columns = history?.experiments ?? [], past = new Map(history?.cases.map(item => [item.caseId, item.statuses]));
  const waiting = (row: CaseRow) => running && isWaiting(row);
  const heading = (key: SortKey, label: string) => <th scope="col" className="results-number" data-extra aria-sort={sort?.key === key ? sort.descending ? "descending" : "ascending" : undefined}>
    <button type="button" onClick={() => onSort(key)}>{label}{sort?.key === key && (sort.descending ? <ArrowDown aria-hidden="true" /> : <ArrowUp aria-hidden="true" />)}</button></th>;
  const names = { checks: "Results by check", repeats: "Results by run", history: "Results in earlier experiments" };
  return <div className="evaluation-table-scroll results-scroll" role="region" aria-label={names[view]} tabIndex={0}>
    <table className="results-table" data-view={view}><caption className="sr-only">{names[view]}. Open a case to see its checks.</caption>
      <thead><tr><th scope="col">Case</th>
        {view === "checks" && <>{groups.map(group => <th key={group} scope="col" data-group-column>{GROUP_LABELS[group]}</th>)}{heading("tokens", "Tokens")}{heading("cost", "Cost")}{heading("time", "Time")}<th scope="col" data-extra>Review</th></>}
        {view === "repeats" && <>{Array.from({ length: passes }, (_, index) => <th key={index} scope="col">Run {index + 1}</th>)}<th scope="col">All runs</th></>}
        {view === "history" && columns.map((item, index) => <th key={item.id} scope="col" data-break={index + 1 < columns.length && columns[index + 1].version !== item.version || undefined} title={`${item.name}, revision ${item.version}`}>
          <span className="results-column-name">{item.name}</span><span className="evaluation-meta">{moment(item.createdAt)} · r{item.version}</span></th>)}
      </tr></thead>
      <tbody ref={body}>{rows.map(row => {
        const { caseId, caseName, result } = row, pending = waiting(row), status = pending ? null : row.status, rating = reviews.get(caseId);
        const first = result?.checks.find(check => check.status === "fail") ?? result?.checks.find(check => check.status === "inconclusive");
        return <tr key={caseId} data-selected={selected === caseId}>
          <th scope="row"><button id={rowId(caseId)} type="button" className="results-case" aria-expanded={selected === caseId} onClick={() => onOpen(caseId)}>
            <Outcome status={status} quiet /><span className="results-case-name">{caseName}</span></button>
          <span className="results-reason">{pending ? "Waiting" : row.missing ? row.detail ?? MISSING[row.missing] : row.status === "pass" ? "" : first?.reason}</span></th>
          {view === "checks" && <>{groups.map(group => { const cell = result && groupCell(result, group); return <td key={group} data-group-column>{pending ? <Outcome status={null} quiet /> : cell
            ? <button type="button" aria-label={`${caseName}, ${GROUP_LABELS[group]}: ${cellText(cell)}`} onClick={() => onOpen(caseId, group)}><Outcome status={cell.status} text={cellText(cell)} quiet={cell.status === "pass"} /></button>
            : <><span aria-hidden="true" className="text-rp-ink-subtle">–</span><span className="sr-only">No check</span></>}</td>; })}
          <td className="results-number" data-extra>{short(result?.snapshot.metrics.totalTokens ?? null)}</td><td className="results-number" data-extra>{cost(result?.snapshot.metrics)}</td><td className="results-number" data-extra>{duration(result?.snapshot.metrics.durationMs ?? null)}</td>
          <td data-extra>{rating ? <Outcome status={rating} /> : result ? <span className="evaluation-meta">Not reviewed</span> : null}</td></>}
          {view === "repeats" && <>{Array.from({ length: passes }, (_, index) => <td key={index}><Outcome status={row.runs[index] ?? "inconclusive"} quiet /></td>)}
            <td className="whitespace-nowrap">{row.runs.filter(item => item === "pass").length} of {passes} passed, needs {row.needed}</td></>}
          {view === "history" && columns.map((item, index) => { const old: Status | null | undefined = past.get(caseId)?.[index]; return <td key={item.id} data-break={index + 1 < columns.length && columns[index + 1].version !== item.version || undefined}>{old ? <Outcome status={old} quiet /> : <><span aria-hidden="true" className="text-rp-ink-subtle">–</span><span className="sr-only">Not part of it</span></>}</td>; })}
        </tr>; })}</tbody>
    </table></div>;
}
const short = (value: number | null) => value === null ? <span className="text-rp-ink-subtle" title="Not reported">–<span className="sr-only">Not reported</span></span> : measurement(value);
const duration = (value: number | null) => value === null ? short(null) : value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} s`;
const cost = (metrics?: SnapshotMetrics) => metrics?.costUsd == null ? short(null) : metrics.costEstimated
  ? <span title="Estimated from list prices"><span aria-hidden="true">~</span>{fmtCost(metrics.costUsd)}<span className="sr-only"> estimated from list prices</span></span> : fmtCost(metrics.costUsd);
