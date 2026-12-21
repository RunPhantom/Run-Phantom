import { judgeOutputLimit, judgePrompt } from "../../../../src/evaluations/judge-request";
import type { CandidatePreview, DatasetRevision, RubricRule } from "../../../../src/evaluations/protocol";
import { estimateListPriceCost } from "../../../../src/pricing/list-prices";

type Match = CandidatePreview["matches"][number];

export function candidateChoices(revision: DatasetRevision, preview: CandidatePreview | undefined, updated: ReadonlyMap<string, number>) {
  const compatible = preview?.datasetId === revision.datasetId && preview.version === revision.version && preview.hash === revision.hash;
  const matches = revision.cases.map((): Match[] => []);
  if (compatible) {
    for (const match of preview.matches) {
      for (const index of match.caseIndexes) matches[index]?.push(match);
    }
  }
  return revision.cases.map((item, index) => {
    // Count every competing match before checking freshness. A stale alternative cannot establish uniqueness.
    const alternatives = matches[index].filter(match => match.runId !== item.sourceRunId);
    const single = alternatives.length === 1 ? alternatives[0] : undefined;
    const suggestion = single && single.responseBytes !== null && updated.get(single.runId) === single.updatedAt ? single : undefined;
    return { matches: matches[index], alternatives, suggestion };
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
