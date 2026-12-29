import { EVIDENCE_RUBRIC_EVALUATOR_VERSION } from "../../../../src/evaluations/evaluator-versions";
import type { Experiment, Review, Rule, Status } from "../../api/evaluations";

export type SamplePercent = 10 | 20 | 50;

type Entry = Pick<Experiment["results"][number], "caseId" | "status" | "inputMatch"> & {
  checks: Array<{ status: Status }>; case: { rules: Array<{ kind: Rule["kind"] }> };
};

// Use a repeatable ordering so that submitting a review cannot move another
// case into the sample. Neither inputs nor responses contribute to selection.
function rank(seed: string) {
  let n = 2166136261;
  for (let i = 0; i < seed.length; i++) n = Math.imul(n ^ seed.charCodeAt(i), 16777619);
  n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
  return (n ^ (n >>> 16)) >>> 0;
}

const labels: Readonly<Record<string, string>> = {
  json: "JSON syntax", jsonPath: "JSON value", output: "Response text", budget: "Usage or latency",
  tools: "Tool path", toolCount: "Tool attempts", toolArgument: "Tool arguments", errors: "Span errors", rubric: "Model rubric",
};

export function reviewBreakdown(experimentId: string, cases: Entry[], reviews: Review[], sample: SamplePercent = 20) {
  const latest = new Map<string, Review>();
  for (const review of reviews) {
    if (review.experimentId !== experimentId) continue;
    const prior = latest.get(review.caseId);
    if (!prior || review.createdAt > prior.createdAt || (review.createdAt === prior.createdAt && review.id > prior.id)) {
      latest.set(review.caseId, review);
    }
  }
  const groups = new Map<string, Set<string>>();
  const add = (label: string, id: string) => {
    if (!groups.has(label)) groups.set(label, new Set());
    groups.get(label)!.add(id);
  };
  let agreements = 0, falsePasses = 0;
  for (const row of cases) {
    const rating = latest.get(row.caseId)?.rating;
    if (!rating) add("Unreviewed", row.caseId);
    if (row.status === "inconclusive") add("Ungraded", row.caseId);
    else if (rating && row.status === rating) agreements++;
    else if (rating) {
      add("Disagreements", row.caseId);
      if (row.status === "pass") falsePasses++;
    }
    if (row.inputMatch !== "match") add("Input issues", row.caseId);
    row.checks.forEach((check, index) => {
      if (check.status !== "fail") return;
      const kind = row.case.rules[index]?.kind;
      add(kind ? labels[kind] ?? kind : "Other checks", row.caseId);
    });
  }
  const ranked = cases.map(({ caseId }) => ({ caseId, order: rank(experimentId + ":" + caseId) }))
    .sort((a, b) => a.order - b.order || (a.caseId < b.caseId ? -1 : a.caseId > b.caseId ? 1 : 0));
  for (const { caseId } of ranked.slice(0, Math.ceil(cases.length * sample / 100))) add(`${sample}% sample`, caseId);
  const compared = agreements + (groups.get("Disagreements")?.size ?? 0);
  return { groups, agreements, compared, latest, falsePasses, falseFailures: compared - agreements - falsePasses };
}

/**
 * The case to show after `reviewed` is saved: itself while the filter still lists it, then the
 * next case in list order (wrapping), or "" once the filter is empty.
 */
export function caseAfterReview(listed: string[], remaining: ReadonlySet<string> | undefined, reviewed: string): string {
  const at = Math.max(0, listed.indexOf(reviewed));
  return [...listed.slice(at), ...listed.slice(0, at)].find(id => remaining?.has(id)) ?? "";
}

type Judgment = { score: number; rating: Review["rating"] };
type Rubric = Extract<Rule, { kind: "rubric" }>;
interface Calibration {
  rule: Rubric;
  version: string;
  pairs: Judgment[];
}

type JudgedCase = Pick<Entry, "caseId" | "inputMatch" | "status"> & {
  case: { rules: Rule[] };
  checks: Array<{ source: "llm" | "code"; status: Status; score: number | null; evaluatorVersion: string }>;
};

// Ratings describe a whole case. A case with multiple checks cannot establish
// whether its reviewer disagreed with one particular model judgment.
export function judgeCalibration(cases: JudgedCase[], latest: Map<string, Review>): Calibration[] {
  const groups = new Map<string, Calibration>();
  for (const row of cases) {
    const rule = row.case.rules[0], check = row.checks[0];
    const rating = latest.get(row.caseId)?.rating;
    if (!rating || row.inputMatch !== "match" || row.status === "inconclusive" ||
      row.case.rules.length !== 1 || rule.kind !== "rubric" || row.checks.length !== 1 ||
      // Answers of yes or no have no passing score to move.
      check.evaluatorVersion === EVIDENCE_RUBRIC_EVALUATOR_VERSION || check.source !== "llm" || check.status !== row.status || check.score === null ||
      !Number.isFinite(check.score) || check.score < 0 || check.score > 1 ||
      !Number.isFinite(rule.threshold) || rule.threshold < 0 || rule.threshold > 1 ||
      (check.score >= rule.threshold) !== (check.status === "pass")) continue;
    const key = JSON.stringify([rule.provider, rule.model, rule.rubric, rule.threshold, check.evaluatorVersion]);
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = { rule, version: check.evaluatorVersion, pairs: [] };
      groups.set(key, bucket);
    }
    bucket.pairs.push({ score: check.score, rating });
  }
  return Array.from(groups.values());
}

export function previewThreshold(pairs: Judgment[], threshold: number) {
  let agree = 0, falsePass = 0, falseFail = 0;
  for (const pair of pairs) {
    const pass = pair.score >= threshold;
    if (pass === (pair.rating === "pass")) agree++;
    else if (pass) falsePass++;
    else falseFail++;
  }
  return { agree, falsePass, falseFail };
}

/** `instructions` holds each different text this judge was given. `undecided` counts rated cases without a verdict from it. */
export interface JudgeAgreement { key: string; rule: Rubric; instructions: Set<string>; undecided: number; bothPass: number; bothFail: number; falsePass: number; falseFail: number }
/**
 * How often each judge and the latest human rating say the same. A rating describes a whole case, so a case counts only when
 * one judge decided it: every other check passed, and no second judge was asked.
 */
export function judgeAgreement(cases: JudgedCase[], latest: ReadonlyMap<string, Review>): JudgeAgreement[] {
  const judges = new Map<string, JudgeAgreement>();
  for (const { caseId, inputMatch, case: { rules }, checks } of cases) {
    const rating = latest.get(caseId)?.rating, at = rules.findIndex(rule => rule.kind === "rubric"), rule = rules[at], check = checks[at];
    if (!rating || inputMatch !== "match" || rule?.kind !== "rubric" || checks.length !== rules.length
      || check.source !== "llm" || checks.some((other, index) => index !== at && (rules[index].kind === "rubric" || other.status !== "pass"))) continue;
    const key = JSON.stringify([rule.provider, rule.model, rule.threshold, rule.reasoning, rule.evidence, check.evaluatorVersion]);
    const judge = judges.get(key) ?? { key, rule, instructions: new Set<string>(), undecided: 0, bothPass: 0, bothFail: 0, falsePass: 0, falseFail: 0 };
    if (check.status === "inconclusive") judge.undecided++;
    else judge[check.status === rating ? check.status === "pass" ? "bothPass" : "bothFail" : check.status === "pass" ? "falsePass" : "falseFail"]++;
    judge.instructions.add(rule.requirements?.map(item => item.text).join("\n") ?? rule.rubric);
    judges.set(key, judge);
  }
  return [...judges.values()];
}

/** Cohen's kappa: 1 is full agreement, 0 is what chance gives. Null while one side has only given one kind of answer. */
export function beyondChance({ bothPass, bothFail, falsePass, falseFail }: JudgeAgreement): number | null {
  const total = bothPass + bothFail + falsePass + falseFail, judgePass = bothPass + falsePass, humanPass = bothPass + falseFail;
  if (!judgePass || judgePass === total || !humanPass || humanPass === total) return null;
  const chance = (judgePass * humanPass + (total - judgePass) * (total - humanPass)) / total ** 2;
  return ((bothPass + bothFail) / total - chance) / (1 - chance);
}
