import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { CheckCheck, RotateCcw } from "lucide-react";
import { liveApi, type FailurePattern } from "../../api/evaluations-f";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { checkSentence } from "./check-text";
import { LIVE_KEY, PATTERN_STATES, patternFacts, patternPath, patternTitle, runs } from "./live-model";
import { When } from "./LiveParts";

export function PatternState({ state }: { state: FailurePattern["state"] }) {
  return <Badge tone={state === "resolved" ? "success" : state === "returned" ? "danger" : "neutral"}>{PATTERN_STATES[state]}</Badge>;
}

export function MarkPattern({ pattern, size = "sm" }: { pattern: FailurePattern; size?: "sm" | "default" }) {
  const queryClient = useQueryClient(), fixed = pattern.state === "resolved";
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  return <span className="live-mark">
    <Button variant="outline" size={size} loading={busy} aria-label={`${fixed ? "Reopen" : "Mark as fixed"}: ${patternTitle(pattern)}`} onClick={() => {
      void (async () => {
        setBusy(true); setError("");
        try { await liveApi.mark(pattern.key, !fixed); await queryClient.invalidateQueries({ queryKey: [...LIVE_KEY, "failures"] }); }
        catch (cause) { setError((cause as Error).message); }
        setBusy(false);
      })();
    }}>{!busy && (fixed ? <RotateCcw aria-hidden="true" /> : <CheckCheck aria-hidden="true" />)}{fixed ? "Reopen" : "Mark as fixed"}</Button>
    {error && <span role="alert" className="live-form-error">{error}</span>}
  </span>;
}

export function PatternList({ patterns, range, label, compact = false }: { patterns: readonly FailurePattern[]; range: string; label: string; compact?: boolean }) {
  return <ul className="live-patterns" aria-label={label}>{patterns.map(pattern => <li key={pattern.key} data-state={pattern.state}>
    <p className="live-pattern-count"><strong>{pattern.runs.toLocaleString("en-US")}</strong> {pattern.runs === 1 ? "run" : "runs"}</p>
    <div className="live-pattern-body">
      <p className="live-pattern-title"><Link to={patternPath(pattern.key, range)}>{patternTitle(pattern)}</Link>{(!compact || pattern.state !== "open") && <PatternState state={pattern.state} />}</p>
      {pattern.check && <p className="live-pattern-rule">{checkSentence(pattern.check.rule)}</p>}
      <p className="evaluation-meta">{patternFacts(pattern).map(fact => `${fact.label}: ${fact.value}`).join(" · ")}</p>
      <p className="evaluation-meta">Last seen <When at={pattern.lastSeen} />{pattern.runs > 1 && <> · First seen <When at={pattern.firstSeen} /></>}</p>
    </div>
    {!compact && <MarkPattern pattern={pattern} />}
  </li>)}</ul>;
}
export const samePattern = ({ runs: count, check }: FailurePattern) => check ? `Failed in ${runs(count)}` : count === 1 ? "Seen in 1 run" : `Same error pattern in ${runs(count)}`;
