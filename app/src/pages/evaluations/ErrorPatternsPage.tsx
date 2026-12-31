import { useQuery } from "@tanstack/react-query";
import { usePolledQuery } from "../../hooks/use-polled-query";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import { lookupRunFacts } from "../../api/runs";
import { liveApi, type FailurePattern, type FailurePatterns } from "../../api/evaluations-f";
import { Select } from "../../components/evaluations/field";
import { LiveNavigation, RunActions, When } from "../../components/evaluations/LiveParts";
import { MarkPattern, PatternList, PatternState, samePattern } from "../../components/evaluations/PatternList";
import { failuresKey, LIVE_KEY, liveRunPath, liveSentence, PATTERN_STATES, PATTERNS_PATH, patternFacts, patternMarks, patternTitle, runs, useLiveRefresh } from "../../components/evaluations/live-model";
import { Button } from "../../components/ui/button";
import { EmptyPanel } from "../../components/ui/empty-panel";
import { Skeleton } from "../../components/ui/skeleton";
import { SegmentedControl } from "../../components/ui/tabs";
import { PageHeader } from "../../components/ui/typography";
import { plural } from "../../utils/helpers";
import { runPath } from "../../utils/navigation";
import { EvaluationAlert, useRefreshEvaluations } from "./data";
import { withQuery } from "./legacy-path";

const RANGES = [{ value: "1", label: "24 hours" }, { value: "7", label: "7 days" }, { value: "30", label: "30 days" }] as const;
const STATES = ["all", "open", "returned", "resolved"] as const;

export function ErrorPatternsPage() {
  const { signature } = useParams(), [params, setParams] = useSearchParams();
  const range = RANGES.find(item => item.value === params.get("range")) ?? RANGES[1], days = Number(range.value) as FailurePatterns["days"];
  const failures = usePolledQuery({ queryKey: failuresKey(days), queryFn: ({ signal }) => liveApi.failures(days, signal), refetchInterval: 60_000, refetchOnWindowFocus: true });
  const refresh = useRefreshEvaluations();
  useLiveRefresh();
  const change = (name: string, value: string, fallback: string) => {
    const next = new URLSearchParams(params);
    if (value === fallback) next.delete(name); else next.set(name, value);
    setParams(next, { replace: true, preventScrollReset: true });
  };
  const alert = <EvaluationAlert message={failures.error ? `Could not load the errors. ${failures.error.message}` : undefined} onRefresh={refresh} />;
  const loading = failures.isLoading && <div role="status" aria-label="Loading repeated errors" className="live-list"><Skeleton className="h-24" /><Skeleton className="h-24" /><Skeleton className="h-24" /></div>;
  if (signature !== undefined) {
    const back = withQuery(PATTERNS_PATH, params), pattern = failures.data?.groups.find(group => group.key === signature);
    return <><LiveNavigation /><div className="evaluation-workspace">
      <Link to={back} className="live-back"><ArrowLeft aria-hidden="true" />Repeated errors</Link>
      {pattern ? <PatternDetail pattern={pattern} range={range.label} alert={alert} /> : <>
        <PageHeader title="Repeated error" className="evaluation-header" />{alert}{loading}
        {failures.data && <EmptyPanel title="This error is not in this period" description={`No run in the last ${range.label} failed this way, or its runs were deleted.`}
          action={<>{range.value !== "30" && <Button variant="outline" onClick={() => change("range", "30", "7")}>Look at 30 days</Button>}<Button asChild variant="outline"><Link to={back}>See all errors</Link></Button></>} />}
      </>}
    </div></>;
  }
  const state = STATES.find(value => value === params.get("state")) ?? "all", groups = failures.data?.groups ?? [];
  const agents = [...new Set(groups.map(group => group.agent))].filter(name => name !== "{…}").sort(), agent = params.get("agent") ?? "";
  const ofAgent = groups.filter(group => !agent || group.agent === agent), shown = ofAgent.filter(group => state === "all" || group.state === state);
  return <><LiveNavigation /><div className="evaluation-workspace">
    <PageHeader title="Repeated errors" className="evaluation-header" description="Failed runs with the same error pattern, counted together. The same pattern can still have different causes." />
    {alert}
    <div className="live-toolbar">
      <SegmentedControl label="Period" size="sm" value={range.value} options={RANGES} onChange={value => change("range", value, "7")} />
      {!!groups.length && <SegmentedControl label="State" size="sm" value={state} onChange={value => change("state", value, "all")}
        options={STATES.map(value => ({ value, label: `${value === "all" ? "All" : PATTERN_STATES[value]} ${ofAgent.filter(group => value === "all" || group.state === value).length}` }))} />}
      {(agents.length > 1 || agent) && <label className="live-agent"><span className="sr-only">Agent</span><Select value={agent} onChange={event => change("agent", event.target.value, "")}><option value="">Every agent</option>
        {[...new Set([...agents, ...agent ? [agent] : []])].map(name => <option key={name} value={name}>{name}</option>)}</Select></label>}
    </div>
    {loading}
    {failures.data && <>
      {shown.length ? <section aria-label="Error patterns" className="evaluation-panel"><PatternList patterns={shown} range={range.value} label="Error patterns" /></section>
        : groups.length ? <EmptyPanel compact title="No errors match these filters" action={<Button variant="outline" size="sm" onClick={() => { setParams(range.value === "7" ? {} : { range: range.value }, { replace: true }); }}>Clear filters</Button>} />
          : failures.data.failedRuns ? <EmptyPanel compact title="No failed runs could be grouped" description="The reasons are below." />
            : <EmptyPanel compact title={failures.data.datedEarlier ? `No failed runs dated in the last ${range.label}` : `No failed runs in the last ${range.label}`} description="When a step or a live check fails, it appears here. Failures that look the same are counted together." />}
      <Coverage report={failures.data} />
    </>}
  </div></>;
}

/** What the list does not show. Always visible, so that a short list never reads as few failures. */
function Coverage({ report }: { report: FailurePatterns }) {
  if (!report.failedRuns && !report.datedEarlier) return null;
  return <section aria-labelledby="live-coverage" className="live-coverage">
    <h2 id="live-coverage" className="sr-only">What is not in this list</h2>
    {report.datedEarlier > 0 && <p><strong>{plural(report.datedEarlier, "failed run")} arrived in this period but {report.datedEarlier === 1 ? "is" : "are"} dated before it.</strong> {report.datedEarlier === 1 ? "It is" : "They are"} not in this list. The clock of the agent may be wrong.{report.days < 30 && " Try a longer period."}</p>}
    {report.failedRuns > 0 && <p>{report.ungrouped ? <strong>{runs(report.ungrouped)} {report.ungrouped === 1 ? "was" : "were"} not grouped.</strong> : "Every failed run is in a group."}{report.ungrouped > 0 && " Errors that cannot be compared safely are left apart instead of guessed at."}</p>}
    {report.failedRuns > report.scannedRuns && <p>Only the latest {report.scannedRuns.toLocaleString("en-US")} of {report.failedRuns.toLocaleString("en-US")} failed runs were read.</p>}
    {report.hasMore && report.groups.length >= 100 && <p>Only the 100 most frequent patterns are shown.</p>}
    {!!report.ungroupedExamples.length && <details><summary>See {report.ungrouped === 1 ? "it" : report.ungrouped > report.ungroupedExamples.length ? `the newest ${report.ungroupedExamples.length}` : "them"}</summary>
      <ul>{report.ungroupedExamples.map(run => <li key={run.runId}><Link to={runPath(run.runId)}>Open run {run.runId.slice(0, 8)}</Link><span className="evaluation-meta">{run.reason}</span></li>)}</ul></details>}
  </section>;
}

function PatternDetail({ pattern, range, alert }: { pattern: FailurePattern; range: string; alert: React.ReactNode }) {
  const ids = pattern.exampleRunIds, facts = useQuery({ queryKey: [...LIVE_KEY, "examples", ...ids], queryFn: ({ signal }) => lookupRunFacts(ids, signal) });
  return <>
    <PageHeader title={patternTitle(pattern)} className="evaluation-header live-pattern-header" actions={<MarkPattern pattern={pattern} size="default" />}
      description={<span className="live-pattern-summary"><PatternState state={pattern.state} />{samePattern(pattern)} in the last {range}</span>} />
    {alert}
    <section aria-label="What these runs share" className="evaluation-panel">
      <dl className="live-facts">
        {pattern.check && <div><dt>Check</dt><dd>{liveSentence(pattern.check.rule)}</dd></div>}
        {patternFacts(pattern).map(fact => <div key={fact.label}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}
        <div><dt>First seen</dt><dd><When at={pattern.firstSeen} /></dd></div><div><dt>Last seen</dt><dd><When at={pattern.lastSeen} /></dd></div>
      </dl>
      {!pattern.check && pattern.messageUse !== "compared" && <p className="evaluation-hint">{pattern.messageUse === "withheld" ? "The messages may hold a secret, so they were not compared or shown. They can differ." : "These runs recorded no message. They share only the details above."}</p>}
      {patternMarks(pattern) && <p className="evaluation-hint">{patternMarks(pattern)}</p>}
    </section>
    <section aria-labelledby="live-examples" className="evaluation-panel">
      <div className="evaluation-panel-head"><h2 id="live-examples">{pattern.runs > ids.length ? `Newest ${ids.length} of ${runs(pattern.runs)}` : pattern.runs === 1 ? "The run" : "Runs"}</h2></div>
      <ul className="live-examples">{ids.map(id => { const run = facts.data?.get(id), name = run?.display_name || run?.event_name || run?.name || `Run ${id.slice(0, 8)}`; return <li key={id}>
        <div className="live-run-body"><p><Link to={liveRunPath(id, !!pattern.check?.problem)} className="live-run-name">{name}</Link>{run && <When at={run.started_at} className="evaluation-meta" />}</p>
          {run?.input_preview && !name.startsWith(run.input_preview.replace(/…$/, "").trimEnd()) && <p className="evaluation-meta">{run.input_preview}</p>}</div>
        <RunActions runId={id} runName={name} /></li>; })}</ul>
    </section>
  </>;
}
