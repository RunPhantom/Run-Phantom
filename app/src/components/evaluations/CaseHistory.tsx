import { Fragment } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { experimentsApi, type MarkedHistoryEntry } from "../../api/evaluations-c";
import { experimentPath } from "../../pages/evaluations/legacy-path";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { measurement } from "./SnapshotPreview";
import { Outcome } from "./outcome";
import { moment } from "../../utils/dates";

function mark({ changes, version }: MarkedHistoryEntry): string {
  const words = [changes.includes("input") && "Input", changes.includes("checks") && "Checks"].filter(Boolean);
  return words.length ? `${words.join(" and ").replace("and C", "and c")} changed in revision ${version}` : "Check engine updated";
}
const labels = (item: MarkedHistoryEntry) => [`Revision ${item.version}`, moment(item.createdAt), item.batch && `run ${item.batch.pass} of ${item.batch.passes}`, item.derivedFrom && "regraded from saved evidence", item.partial && "partial experiment", item.origin === "promptRun" && "prompt run"].filter(Boolean).join(" · ");

/** No pass rate, because the rows above and below a divider do not answer the same question. */
export function CaseHistory({ datasetId, caseId }: { datasetId: string; caseId: string }) {
  const history = useQuery({ queryKey: ["evaluations", "case-history", datasetId, caseId], queryFn: ({ signal }) => experimentsApi.caseHistory(datasetId, caseId, signal), retry: 1,
    // Each read adds older experiments. When a read adds none, the rest cannot be read.
    refetchInterval: ({ state }) => state.data?.notIndexed && state.dataUpdateCount < 12 ? 400 : false });
  const data = history.data;
  return <section aria-label="Case history" className="case-history space-y-3 border-t border-rp-line-muted pt-5">
    <h2>History</h2>
    {history.isLoading && <p role="status" className="evaluation-meta">Loading the history of this case…</p>}
    {history.error && <div role="alert" className="evaluation-alert"><span>{history.error.message}</span><Button size="sm" variant="outline" onClick={() => void history.refetch()}>Try again</Button></div>}
    {data && !data.entries.length && <p className="evaluation-empty-note">No finished experiment has a result for this case yet.</p>}
    {!!data?.entries.length && <ol>{data.entries.map((item, index) => <Fragment key={item.experimentId}>
      <li className="history-entry"><Outcome status={item.status} />
        <div className="min-w-0"><Link className="font-medium [overflow-wrap:anywhere]" to={experimentPath(item.experimentId, caseId)}>{item.experimentName}</Link><p className="evaluation-meta">{labels(item)}</p>
          {item.firstFailure && <p className="[overflow-wrap:anywhere]">{item.firstFailure}</p>}</div>
        <p className="evaluation-meta tabular-nums">{item.durationMs === null ? "Time not reported" : measurement(Math.round(item.durationMs), " ms")}<br />{item.totalTokens === null ? "Tokens not reported" : measurement(item.totalTokens, " tokens")}</p></li>
      {!!item.changes.length && index + 1 < data.entries.length && <li className="history-break"><span>{mark(item)}</span></li>}</Fragment>)}</ol>}
    {data?.hasMore && <p className="evaluation-meta">Showing the newest {data.entries.length} results.</p>}
    {!!data?.notIndexed && <p role="status" className="evaluation-meta">{plural(data.notIndexed, "older experiment")} not included yet.</p>}
  </section>;
}
