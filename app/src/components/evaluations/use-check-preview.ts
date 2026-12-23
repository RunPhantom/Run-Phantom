import { useEffect, useState } from "react";
import type { Rule, RuleResult } from "../../../../src/evaluations/protocol";
import { checksApi } from "../../api/evaluations-a";

export interface CheckPreviewState { results: ReadonlyMap<string, RuleResult>; waiting: boolean; error: string }
export interface CheckPreview extends CheckPreviewState { resultOf: (rule: Rule) => RuleResult | null; retry: () => void }
const DELAY_MS = 250;
const idle: CheckPreviewState = { results: new Map(), waiting: false, error: "" };
const keyOf = (rule: Rule) => JSON.stringify(rule);

/** Grades the finished checks on the run shortly after they change. Results belong to one exact rule on one exact snapshot, so an old answer never sits beside a new check. */
export function useCheckPreview(runId: string, outputSpanId: string, snapshotTag: string, rules: readonly Rule[]): CheckPreview {
  const scope = `${runId}\n${outputSpanId}\n${snapshotTag}`, request = JSON.stringify(rules);
  const [state, setState] = useState<CheckPreviewState & { scope: string }>({ ...idle, scope: "" });
  const [attempt, setAttempt] = useState(0);
  const known = state.scope === scope ? state.results : idle.results;
  const missing = !!snapshotTag && rules.some(rule => !known.has(keyOf(rule)));
  useEffect(() => {
    if (!snapshotTag || !missing) return;
    const wanted = JSON.parse(request) as Rule[], controller = new AbortController();
    const timer = setTimeout(() => {
      checksApi.preview({ runId, ...(outputSpanId ? { outputSpanId } : {}), rules: wanted }, controller.signal).then(({ checks }) => {
        if (!controller.signal.aborted) setState({ scope, results: new Map(wanted.map((rule, index) => [keyOf(rule), checks[index]])), waiting: false, error: "" });
      }, (cause: unknown) => {
        if (!controller.signal.aborted) setState({ scope, results: new Map(), waiting: false, error: cause instanceof Error ? cause.message : "The preview failed." });
      });
    }, DELAY_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [scope, request, missing, attempt, runId, outputSpanId, snapshotTag]);
  const error = state.scope === scope ? state.error : "";
  return { results: known, waiting: missing && !error, error, resultOf: rule => known.get(keyOf(rule)) ?? null, retry: () => { setState({ ...idle, scope }); setAttempt(count => count + 1); } };
}
