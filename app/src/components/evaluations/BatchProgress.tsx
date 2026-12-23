import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Square } from "lucide-react";
import type { ExecutionBatch, Status } from "../../../../src/evaluations/protocol";
import { executionApi } from "../../api/evaluations-d";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";

export const VERDICTS: Record<Status, string> = { pass: "Passed", fail: "Failed", inconclusive: "Could not check" };
const HEADINGS: Record<ExecutionBatch["status"], string> = { running: "Running", completed: "Finished", cancelled: "Stopped by you", interrupted: "Stopped before the end" };

function progressText({ progress, runsPerCase }: ExecutionBatch): string {
  if (!progress) return "";
  const pass = runsPerCase > 1 ? `Pass ${progress.pass} of ${runsPerCase}. ` : "";
  return pass + (progress.waiting ? "All calls have ended. Waiting for late steps." : `${progress.answered} of ${plural(progress.total, "call")} ended.`);
}
/** Says what the finished runs mean, and never calls a partial or stopped result a pass. */
function resultText({ status, cases, omittedCases, problem, runsPerCase, experimentIds }: ExecutionBatch): string {
  const count = (wanted: Status) => cases.filter(item => item.status === wanted).length;
  if (status !== "completed") return `${problem ?? "Calls that were already sent may still have changed something."}${runsPerCase > 1 ? ` ${experimentIds.length} of ${runsPerCase} passes were saved.` : ""} There is no result for the release gate.`;
  return `${count("pass")} of ${plural(cases.length, "case")} passed · ${count("fail")} failed · ${count("inconclusive")} could not be checked.${omittedCases ? ` Partial: ${cases.length} of ${cases.length + omittedCases} cases. This cannot be used for a release gate.` : ""}`;
}

export function BatchProgress({ initial, resultPath, onAgain }: { initial: ExecutionBatch; resultPath: (batch: ExecutionBatch) => string | null; onAgain: () => void }) {
  const queryClient = useQueryClient(), heading = useRef<HTMLHeadingElement>(null);
  const { data = initial, error, refetch } = useQuery({ queryKey: ["evaluations", "batch", initial.id], queryFn: ({ signal }) => executionApi.batch(initial.id, signal), initialData: initial, retry: false,
    // Steps can still arrive after the end, and they take a result back.
    refetchInterval: query => query.state.data?.status === "running" && !query.state.error ? 1000 : 5000 });
  const [stopping, setStopping] = useState(false), [stopError, setStopError] = useState("");
  const running = data.status === "running", path = running ? null : resultPath(data), late = data.cases.filter(item => item.lateSteps).length;
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => { if (!running) void queryClient.invalidateQueries({ queryKey: ["evaluations", "experiments"] }); }, [queryClient, running, data.experimentIds.length, late]);
  async function stop() {
    setStopping(true); setStopError("");
    try { queryClient.setQueryData(["evaluations", "batch", initial.id], await executionApi.stopBatch(initial.id)); }
    catch (cause) { setStopError(cause instanceof Error ? cause.message : "Could not stop these calls."); }
    finally { setStopping(false); }
  }
  return <section aria-label="Agent calls" className="space-y-4 [overflow-wrap:anywhere]">
    <div className="space-y-1">
      <h3 ref={heading} tabIndex={-1} className="evaluation-focus-title text-sm font-semibold">{HEADINGS[data.status]} · {data.name}</h3>
      <p role="status" className="text-13">{running ? progressText(data) : resultText(data)}</p>
      {running && <p className="evaluation-meta">You can close this window. The calls go on, and Run and compare shows them again.</p>}
    </div>
    {late > 0 && <p className="evaluation-caution">{late === 1 ? "The trace of 1 case" : `The traces of ${late} cases`} changed after grading, so {late === 1 ? "it counts" : "they count"} as could not check. Run again and choose a fixed wait for late steps.</p>}
    {error && <p role="alert" className="text-13 text-rp-danger">Could not refresh the progress. The calls are not affected. <Button variant="link" onClick={() => void refetch()}>Try again</Button></p>}
    {stopError && <p role="alert" className="text-13 text-rp-danger">{stopError}</p>}
    <ul className="evaluation-batch-cases" aria-label="Cases" tabIndex={0}>
      {data.cases.map(item => {
        const runs = item.pass + item.fail + item.inconclusive, waiting = running && item.status === "inconclusive" && runs < data.runsPerCase;
        return <li key={item.caseId}>
          <span className="min-w-0">{item.caseName}{item.problems && <span className="evaluation-meta block">{item.problems.join(" ")}</span>}</span>
          {data.runsPerCase > 1 && runs > 0 && <span className="evaluation-meta">{item.pass} of {running ? runs : data.runsPerCase} passed, needs {item.needed}</span>}
          <span className="evaluation-outcome" data-outcome={waiting ? "pending" : item.status}>{waiting ? "Waiting" : VERDICTS[item.status]}</span>
        </li>;
      })}
    </ul>
    <div className="flex flex-wrap items-center gap-3">
      {running ? <Button variant="destructive-outline" loading={stopping} onClick={() => void stop()}><Square aria-hidden="true" />Stop</Button> : <>
        {path && <Button asChild><Link to={path} className="evaluation-result-link">{!data.explainedBy ? `See saved run 1 of ${data.runsPerCase}` : path.includes("/compare?") ? "See the comparison" : "See the results"}</Link></Button>}
        <Button variant={path ? "outline" : "default"} onClick={onAgain}>Run again</Button>
      </>}
      {running && <span className="evaluation-meta">Stopping cannot undo what your agent has already done.</span>}
    </div>
  </section>;
}
