import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Trash2 } from "lucide-react";
import { lookupRunFacts } from "../../api/runs";
import { runQuestion } from "../../utils/helpers";
import { liveApi, type StandingCheck, type StandingRun } from "../../api/evaluations-f";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Skeleton } from "../ui/skeleton";
import type { RuleResult, StandingRule } from "../../../../src/evaluations/protocol";
import { explainCheck } from "./check-text";
import { shareText } from "./LiveJudging";
import { LiveTrendChart, RunRow } from "./LiveParts";
import { checksKey, LIVE_KEY, liveSentence, reviews, trendKey, trendNotes, trendParts, trendTotals } from "./live-model";

const FAILURES_SHOWN = 3;
export function LiveCheckCard({ check, days, onEdit, onDeleted }: { check: StandingCheck; days: number; onEdit: () => void; onDeleted: () => void }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [deleting, setDeleting] = useState(false), [allRuns, setAllRuns] = useState(false);
  const { data: trend, ...query } = useQuery({
    queryKey: trendKey(check.id, check.revision, days), queryFn: ({ signal }) => liveApi.trend(check.id, days, signal),
    refetchInterval: ({ state }) => state.data?.waiting ? 5_000 : 60_000, placeholderData: (previous, last) => last?.queryKey[3] === check.id && last.queryKey[4] === check.revision ? previous : undefined,
  });
  const shown = trend ? [...new Set([...trend.recentFailures, ...trend.recent].map(run => run.runId))] : [];
  const questions = useQuery({ queryKey: [...LIVE_KEY, "questions", ...shown], enabled: shown.length > 0,
    queryFn: async ({ signal }) => new Map([...await lookupRunFacts(shown, signal)].map(([id, run]) => [id, runQuestion(run)])), placeholderData: previous => previous });
  async function toggle() {
    setBusy(true); setError("");
    try {
      const { name, agent, rules, enabled, judging } = check;
      await liveApi.update(check, { name, agent, rules, enabled: !enabled, ...(judging ? { judging } : {}) });
    } catch (cause) { setError((cause as Error).message); }
    await queryClient.invalidateQueries({ queryKey: checksKey });
    void queryClient.invalidateQueries({ queryKey: LIVE_KEY });
    setBusy(false);
  }
  const titleId = `live-check-${check.id}`;
  const list = allRuns ? trend?.recent : trend?.recentFailures.slice(0, FAILURES_SHOWN);
  const today = trend?.days.at(-1), sentences = check.rules.map(liveSentence);
  return <article className="evaluation-panel live-card" aria-labelledby={titleId} data-off={!check.enabled || undefined}>
    <header className="live-card-head">
      <div className="min-w-0">
        <h2 id={titleId}>{check.name}</h2>
        <p className="evaluation-meta">{check.agent ?? "Every agent"}{check.judging && ` · A model judges ${shareText(check.judging.samplePercent)}`}</p>
      </div>
      <div className="live-card-actions">
        <Button variant="ghost" size="icon" aria-label={`Edit ${check.name}`} title="Edit" onClick={onEdit}><Pencil aria-hidden="true" /></Button>
        <Button variant="ghost" size="icon" aria-label={`Delete ${check.name}`} title="Delete" onClick={() => setDeleting(true)}><Trash2 aria-hidden="true" /></Button>
        <button type="button" role="switch" className="live-switch" aria-checked={check.enabled} aria-label={`Check new runs with ${check.name}`} disabled={busy} onClick={() => { void toggle(); }}>
          <span aria-hidden="true" className="live-switch-track" /><span aria-hidden="true">{check.enabled ? "On" : "Off"}</span></button>
      </div>
    </header>
    {(sentences.length > 1 || sentences[0] !== check.name) && <ul className="live-rule-list" aria-label="A run passes when">{sentences.map((sentence, index) => <li key={index}>{sentence}</li>)}</ul>}
    {error && <p role="alert" className="live-form-error">{error}</p>}
    {trend ? <>
      {query.isError && <p role="alert" className="live-form-error">These numbers may be old. {query.error.message}</p>}
      <div className="live-card-trend">
        <div className="live-counts">
          <p className="live-today" data-failing={!!today?.fail || undefined}><strong>{today?.fail ?? 0}</strong> failed today</p>
          <ul aria-label={`Results of the last ${days} days`}>{trendParts(trendTotals(trend)).map(part => <li key={part.text} data-tone={part.tone}>{part.text}</li>)}</ul>
          <ul className="live-notes">{trendNotes(trend, check.enabled, check.updatedAt, check.judging).map(note => <li key={note}>{note}</li>)}</ul>
        </div>
        <LiveTrendChart trend={trend} name={check.name} />
      </div>
      {!!trend.recent.length && <section aria-label={allRuns ? "Latest runs" : "Latest failures"} className="live-runs">
        <div className="live-runs-head"><h3>{allRuns ? "Latest runs" : "Latest failures"}</h3>
          <Button variant="link" size="sm" onClick={() => setAllRuns(!allRuns)}>{allRuns ? "Show failures only" : "Show all recent runs"}</Button></div>
        {list?.length ? <ul>{list.map(run => <RunRow key={run.runId} run={run} question={questions.data?.get(run.runId)} onlyFailures={!allRuns} review={reviews(check.rules)} reasons={<Reasons run={run} check={check} />} />)}</ul>
          : <p className="evaluation-meta">No failures in the last {days} days.</p>}
      </section>}
    </> : query.isError ? <p role="alert" className="live-form-error">Could not load the results. {query.error.message} <Button variant="link" size="sm" onClick={() => { void query.refetch(); }}>Try again</Button></p>
      : <div className="live-card-trend" role="status" aria-label="Loading results"><Skeleton className="h-24" /><Skeleton className="h-40" /></div>}
    <ConfirmDialog open={deleting} onOpenChange={setDeleting} title={`Delete “${check.name}”?`} confirmLabel="Delete check" busyLabel="Deleting"
      description="Its results are deleted too. Your runs stay. To keep the results, turn the check off instead."
      onConfirm={async () => { await liveApi.remove(check.id); await queryClient.invalidateQueries({ queryKey: checksKey }); onDeleted(); }} />
  </article>;
}

/** What the judge said about each requirement that was not met. */
function unmet(rule: StandingRule | undefined, { status, requirements }: RuleResult): string[] | null {
  if (rule?.kind !== "rubric" || status !== "fail") return null;
  const lines = (requirements ?? []).flatMap(({ id, met, note }) => {
    const text = rule.requirements?.find(item => item.id === id)?.text;
    return met === "no" && text ? [`Not met: ${text}${note ? ` The judge said: ${note}` : ""}`] : [];
  });
  return lines.length ? lines : null;
}
function Reasons({ run, check }: { run: StandingRun; check: StandingCheck }) {
  const told = run.checks.map((result, index) => ({ result, rule: check.rules[index] })).filter(({ result }) => result.status === run.status && run.status !== "pass");
  // A run that did not finish has the same reason for every check.
  const lines = [...new Set(told.flatMap(({ result, rule }) => unmet(rule, result) ?? [rule && rule.kind !== "review" ? explainCheck(rule, result) : result.reason]))];
  if (!lines.length) return null;
  return <ul className="live-reasons">{lines.slice(0, 3).map(line => <li key={line}>{line}</li>)}{lines.length > 3 && <li>And {lines.length - 3} more.</li>}</ul>;
}
