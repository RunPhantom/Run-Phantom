import type { ExperimentCandidates } from "./experiment-candidates";
import { judgeOutputLimit, judgePrompt } from "../../../../src/evaluations/judge-request";
import type { CandidatePreview, DatasetRevision, RubricRule } from "../../../../src/evaluations/protocol";
import { estimateListPriceCost } from "../../../../src/pricing/list-prices";

type Match = CandidatePreview["matches"][number];

/** Source runs are the recorded baseline of some case. Grading one shows nothing about a change. */
export function sourceRuns(revision: DatasetRevision): ReadonlySet<string> {
  return new Set(revision.cases.flatMap(item => item.sourceRunId ?? []));
}

export function candidateChoices(revision: DatasetRevision, preview: CandidatePreview | undefined, updated: ReadonlyMap<string, number>) {
  const compatible = preview?.datasetId === revision.datasetId && preview.version === revision.version && preview.hash === revision.hash;
  const matches = revision.cases.map((): Match[] => []);
  if (compatible) {
    for (const match of preview.matches) {
      for (const index of match.caseIndexes) matches[index]?.push(match);
    }
  }
  const sources = sourceRuns(revision);
  return revision.cases.map((_item, index) => {
    const alternatives = matches[index].filter(match => !sources.has(match.runId));
    // Count every competing match before checking freshness. A stale alternative cannot establish uniqueness.
    const newer = alternatives.filter(match => match.newerCaseIndexes.includes(index));
    const single = newer.length === 1 ? newer[0] : undefined;
    const unchecked = !!single && preview!.uncheckedAt !== null && preview!.uncheckedAt >= single.updatedAt;
    const suggestion = single && !unchecked && single.responseBytes !== null && updated.get(single.runId) === single.updatedAt ? single : undefined;
    return { matches: matches[index], alternatives, single, unchecked, suggestion };
  });
}

interface JudgeGroup {
  provider: RubricRule["provider"]; model: string; calls: number; costUsd: number | null;
}

const encoder = new TextEncoder();

/** Plan one call per rubric. No cache discounts; reserve a token per UTF-8 byte plus message framing. */
export function judgePlan(revision: DatasetRevision, responseBytes: readonly (number | null)[]) {
  const groups = new Map<string, JudgeGroup>();
  const at = Date.now();
  let calls = 0;
  revision.cases.forEach((item, index) => {
    for (const rule of item.rules) {
      if (rule.kind !== "rubric") continue;
      const key = rule.provider + ":" + rule.model;
      const group = groups.get(key) ?? { provider: rule.provider, model: rule.model, calls: 0, costUsd: 0 };
      groups.set(key, group);
      group.calls++;
      calls++;
      const bytes = responseBytes[index];
      if (group.costUsd === null || item.input === null || bytes == null || !Number.isSafeInteger(bytes) || bytes < 0) { group.costUsd = null; continue; }
      const { system, userData } = judgePrompt(rule, item.input, "");
      const inputTokens = encoder.encode(system + userData).byteLength + bytes + 1024;
      const cost = estimateListPriceCost({ provider: rule.provider, model: rule.model, at, inputTokens, outputTokens: judgeOutputLimit(rule) });
      group.costUsd = cost.kind === "estimated" ? group.costUsd + cost.totalUsd : null;
    }
  });
  const rows = Array.from(groups.values());
  const totalUsd = rows.some(group => group.costUsd === null) ? null : rows.reduce((sum, group) => sum + group.costUsd!, 0);
  return { calls, totalUsd, groups: rows };
}

/** Normalize a complete one-to-one selection to the order of the immutable cases. */
export function registeredRunIds(revision: DatasetRevision, draft?: ExperimentCandidates): string[] | null {
  if (!draft || draft.datasetId !== revision.datasetId || draft.version !== revision.version || draft.datasetHash !== revision.hash ||
    !Array.isArray(draft.assignments) || !revision.cases.length || draft.assignments.length !== revision.cases.length) return null;
  const sources = sourceRuns(revision);
  const byCase = new Map<string, string>();
  const runs = new Set<string>();
  for (const item of draft.assignments) {
    if (!item || typeof item.runId !== "string" || !item.runId.trim() || item.runId.length > 128 ||
      byCase.has(item.caseId) || sources.has(item.runId) || runs.has(item.runId)) return null;
    byCase.set(item.caseId, item.runId);
    runs.add(item.runId);
  }
  if (revision.cases.some(item => item.input === null || !byCase.has(item.id))) return null;
  return revision.cases.map(item => byCase.get(item.id)!);
}

/** Never apply a partial or stale handoff, even when some captures match. */
export function verifiedCaptures(revision: DatasetRevision, requested: string[] | null, preview: CandidatePreview | undefined,
  eligible: ReadonlyMap<string, number>) {
  if (!requested || !preview || preview.unavailable || preview.samples || preview.hasMore ||
    preview.inspected !== revision.cases.length || preview.matches.length !== revision.cases.length) return null;
  const choices = candidateChoices(revision, preview, eligible);
  const selections = new Map<string, { runId: string; updatedAt: number; outputSpanId: string }>();
  for (const [index, item] of revision.cases.entries()) {
    const match = choices[index].alternatives.find(row => row.runId === requested[index]);
    if (!match || match.updatedAt !== eligible.get(match.runId) || !Number.isSafeInteger(match.updatedAt) ||
      match.responseBytes === null || !Number.isSafeInteger(match.responseBytes) || match.responseBytes < 0 ||
      !/^[a-f0-9]{64}$/.test(match.snapshotTag)) return null;
    selections.set(item.id, { runId: match.runId, updatedAt: match.updatedAt, outputSpanId: "" });
  }
  return selections;
}
