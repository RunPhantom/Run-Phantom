import type { Database } from "bun:sqlite";
import { decidingSpans, judgeKeyOf, requirementsVerdict, scoreGap } from "./judge";
import { earlierMessages, judgedRequirements, judgeEvidence, requirementsRequest, scoreRequest } from "./judge-request";
import { EVIDENCE_RUBRIC_EVALUATOR_VERSION, evaluatorVersion } from "./evaluator-versions";
import type { CaseResult, Experiment, RubricRule, RuleResult } from "./protocol";
import { getExperiment } from "./store";

/** A hosted model can change behind the same name, so an old answer stops counting. */
export const REUSE_DAYS = 30;
const MAX_AGE_MS = REUSE_DAYS * 24 * 60 * 60 * 1000;

type Asked = Pick<CaseResult, "snapshot"> & { case: Pick<CaseResult["case"], "input" | "expectedAnswer"> };
function prepare(rule: RubricRule, { snapshot, case: item }: Asked) {
  if (rule.provider === "local") return null;
  const hosted = { ...rule, provider: rule.provider };
  if (evaluatorVersion(rule) !== EVIDENCE_RUBRIC_EVALUATOR_VERSION) {
    if (scoreGap(snapshot, item.input) !== null || item.input === null || snapshot.output.value === null) return null;
    return { key: judgeKeyOf(hosted, scoreRequest(hosted, item.input, snapshot.output.value, earlierMessages(snapshot))), evidence: null };
  }
  const evidence = judgeEvidence(rule, snapshot, item.input, item.expectedAnswer);
  return evidence.gap === null ? { key: judgeKeyOf(hosted, requirementsRequest(rule, evidence)), evidence } : null;
}
/** A local model name can point to other weights tomorrow, so its answers have no key and are never reused. */
export const judgeKeyFor = (rule: RubricRule, result: Asked): string | null => prepare(rule, result)?.key ?? null;

export function createJudgeReuse(db: Database, now: () => number = Date.now) {
  let last: Experiment | null = null;
  const source = (id: string): Experiment | null => {
    if (last?.id !== id) try { last = getExperiment(id); } catch { return null; }
    return last;
  };
  return (rule: RubricRule, result: CaseResult): RuleResult | null => {
    const asked = prepare(rule, result);
    if (!asked) return null;
    const rows = db.query("SELECT experiment_id experimentId,case_id caseId,check_index position,judged_at judgedAt FROM evaluation_judge_index WHERE judge_key=? AND judged_at>? ORDER BY judged_at DESC LIMIT 5")
      .all(asked.key, now() - MAX_AGE_MS) as Array<{ experimentId: string; caseId: string; position: number; judgedAt: number }>;
    for (const { experimentId, caseId, position, judgedAt } of rows) {
      const original = source(experimentId)?.results.find(item => item.caseId === caseId), check = original?.checks[position];
      if (!original || !check || check.judgeKey !== asked.key || check.reusedFrom || check.status === "inconclusive") continue;
      const { usage: _usage, sent: _sent, ...answer } = check, reusedFrom = { experimentId, judgedAt };
      if (!asked.evidence) {
        if (check.score === null) continue;
        // The threshold is not part of the question, so the same score can pass one check and fail another.
        return { ...answer, status: check.score >= rule.threshold ? "pass" : "fail", expected: { provider: rule.provider, model: rule.model, rubric: rule.rubric, threshold: rule.threshold },
          spanIds: result.snapshot.output.spanId ? [result.snapshot.output.spanId] : [], reusedFrom };
      }
      const requirements = judgedRequirements(rule), before = original.case.rules[position];
      if (check.requirements?.length !== requirements.length || before?.kind !== "rubric") continue;
      const steps = judgeEvidence(before, original.snapshot, original.case.input, original.case.expectedAnswer);
      if (steps.gap !== null) continue;
      // The same evidence can come from another run, whose steps have other IDs, and a requirement can have been renamed.
      const answers = check.requirements.map(({ spanId, ...item }, index) => {
        const cited = spanId === undefined ? null : asked.evidence.spans[steps.spans.indexOf(spanId)];
        return { ...item, id: requirements[index].id, ...(cited ? { spanId: cited } : {}) };
      });
      return { ...answer, ...requirementsVerdict(answers, asked.evidence.systemPrompt, requirements, asked.evidence.missing), requirements: answers, spanIds: decidingSpans(answers, result.snapshot.output.spanId), reusedFrom };
    }
    return null;
  };
}
