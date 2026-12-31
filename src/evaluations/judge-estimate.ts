import { callCeiling } from "./judge-consent";
import { NO_KEY, scoreGap } from "./judge";
import { getEffectiveSecret } from "../secret-store";
import { readLocalJudge } from "./judge-local";
import { earlierMessages, judgeEvidence, judgeInputs, credentialGap, requirementsRequest, scoreRequest } from "./judge-request";
import { EVIDENCE_RUBRIC_EVALUATOR_VERSION, evaluatorVersion } from "./evaluator-versions";
import { loadSnapshot } from "./loader";
import type { CaseResult, JudgeEstimate, JudgeInput, RubricRule } from "./protocol";
import { pendingCase } from "./service";
import * as store from "./store";
import { EvaluationError, parseExperimentDraft, object } from "./validation";

export type JudgedCase = Pick<CaseResult, "caseId" | "caseName" | "snapshot" | "case" | "inputMatch">;
export const missingKey = ({ provider }: RubricRule): string | null => provider === "local" || getEffectiveSecret(provider) ? null : NO_KEY;
function localProblem({ provider, model }: RubricRule): string | null {
  if (provider !== "local") return null;
  const { config, status } = readLocalJudge();
  return !config ? status.reason : config.model !== model ? "The local judge file names a different model than this check" : null;
}
/** Why this check could judge no run at all at the moment. */
export const judgeProblem = (rule: RubricRule): string | null => missingKey(rule) ?? localProblem(rule);
/** Why this check would send nothing, or the most it can cost. Builds the same request that a run sends. */
export function planCheck(rule: RubricRule, { snapshot, case: item, inputMatch }: JudgedCase): { gap: string } | { gap: null; ceiling: number | null; systemPrompt: boolean; evidence: boolean; /** What the recording lacks. */ missing?: string } {
  if (inputMatch !== "match" || item.input === null) return { gap: inputMatch === "mismatch" ? "The input of this run differs from the case" : "The input of the case or the run is not available" };
  if (evaluatorVersion(rule) === EVIDENCE_RUBRIC_EVALUATOR_VERSION) {
    const evidence = judgeEvidence(rule, snapshot, item.input, item.expectedAnswer);
    if (evidence.gap !== null) return evidence;
    const hidden = credentialGap(evidence.record);
    if (hidden !== null) return { gap: hidden };
    const problem = localProblem(rule);
    if (problem) return { gap: problem };
    const { promptBytes, maxOutputTokens } = requirementsRequest(rule, evidence);
    return { gap: null, ceiling: callCeiling(rule, promptBytes, maxOutputTokens), systemPrompt: evidence.systemPrompt, evidence: true, ...(evidence.missing ? { missing: evidence.missing.reason } : {}) };
  }
  const gap = scoreGap(snapshot, item.input);
  if (gap !== null || rule.provider === "local" || snapshot.output.value === null) return { gap: gap ?? "The response of this run is not complete" };
  const hidden = credentialGap({ input: item.input, output: snapshot.output.value, earlier: earlierMessages(snapshot) });
  if (hidden !== null) return { gap: hidden };
  const { promptBytes, maxOutputTokens } = scoreRequest({ ...rule, provider: rule.provider }, item.input, snapshot.output.value, earlierMessages(snapshot));
  return { gap: null, ceiling: callCeiling(rule, promptBytes, maxOutputTokens), systemPrompt: true, evidence: false };
}
const usd = (microusd: number | null): number | null => microusd === null ? null : microusd / 1_000_000;

export function estimateJudges(cases: readonly JudgedCase[]): JudgeEstimate {
  interface Target { provider: RubricRule["provider"]; model: string; calls: number; ceiling: number | null; sends: Set<JudgeInput> }
  const targets = new Map<string, Target>(), notSent: JudgeEstimate["notSent"] = [], cannotPass: JudgeEstimate["cannotPass"] = [], withoutSystemPrompt = new Set<JudgedCase>();
  for (const result of cases) result.case.rules.forEach((rule, check) => {
    if (rule.kind !== "rubric") return;
    const plan = planCheck(rule, result);
    const reason = plan.gap ?? missingKey(rule);
    if (plan.gap !== null || reason !== null) { notSent.push({ caseId: result.caseId, caseName: result.caseName, check, reason: reason! }); return; }
    if (plan.missing) cannotPass.push({ caseId: result.caseId, caseName: result.caseName, check, reason: plan.missing });
    if (plan.evidence && !plan.systemPrompt) withoutSystemPrompt.add(result);
    const key = JSON.stringify([rule.provider, rule.model]), target = targets.get(key) ?? { provider: rule.provider, model: rule.model, calls: 0, ceiling: 0, sends: new Set<JudgeInput>() };
    target.calls++;
    target.ceiling = target.ceiling === null || plan.ceiling === null ? null : target.ceiling + plan.ceiling;
    for (const input of judgeInputs(rule, evaluatorVersion(rule))) target.sends.add(input);
    targets.set(key, target);
  });
  const rows = [...targets.values()];
  const total = rows.some(row => row.ceiling === null) ? null : rows.reduce((sum, row) => sum + row.ceiling!, 0);
  return { calls: rows.reduce((sum, row) => sum + row.calls, 0), maximumCostUsd: usd(total), notSent, cannotPass, withoutSystemPrompt: [...withoutSystemPrompt].map(item => item.caseName),
    targets: rows.map(({ provider, model, calls, ceiling, sends }) => ({ provider, model, calls, maximumCostUsd: usd(ceiling), sends: [...sends] })) };
}

/** Reads the chosen runs as a start would, and sends and stores nothing. */
export function estimateExperiment(body: unknown): JudgeEstimate {
  const draft = parseExperimentDraft({ ...object(body), name: "Estimate", allowMissing: true }), revision = store.getRevision(draft.datasetId, draft.version);
  const cases = new Map(revision.cases.map(item => [item.id, item]));
  return estimateJudges(draft.assignments.flatMap(({ caseId, runId, outputSpanId, expectedUpdatedAt }) => {
    const item = cases.get(caseId);
    if (!item) throw new EvaluationError("A chosen case is not in this dataset revision");
    return item.rules.some(rule => rule.kind === "rubric") ? pendingCase(item, runId, loadSnapshot(runId, outputSpanId, undefined, expectedUpdatedAt)) : [];
  }));
}
