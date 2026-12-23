import type { ExperimentCandidates } from "./experiment-candidates";
import { judgeOutputLimit, judgePrompt } from "../../../../src/evaluations/judge-request";
import type { CandidatePreview, DatasetCase, DatasetRevision, RubricRule } from "../../../../src/evaluations/protocol";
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
  const deleted = new Set(compatible ? preview.deletedSourceCaseIndexes : []);
  return revision.cases.map((_item, index) => {
    const alternatives = matches[index].filter(match => !sources.has(match.runId));
    // Count every competing match before checking freshness. A stale alternative cannot establish uniqueness.
    const newer = alternatives.filter(match => match.newerCaseIndexes.includes(index));
    const single = newer.length === 1 ? newer[0] : undefined;
    const unreadAt = compatible ? preview.uncheckedAt[index] ?? null : null;
    const unreadStart = compatible ? preview.uncheckedStartedAt[index] ?? null : null;
    const mayFollow = (match: Match) => unreadStart !== null && unreadStart >= match.startedAt;
    const unchecked = unreadAt !== null && (single ? unreadAt >= single.updatedAt || mayFollow(single) : !newer.length);
    const suggestion = single && !unchecked && single.responseBytes !== null && updated.get(single.runId) === single.updatedAt ? single : undefined;
    // Several people or versions may answer one question. The one that started last is the version under test.
    const latest = newer.reduce<Match | undefined>((best, match) => !best || match.startedAt > best.startedAt || match.startedAt === best.startedAt && match.updatedAt > best.updatedAt ? match : best, undefined);
    const newest = latest && updated.get(latest.runId) === latest.updatedAt ? latest : undefined;
    // Without its source run, a case cannot tell an older match from a newer one.
    const rest = alternatives.filter(match => !newer.includes(match)), sourceDeleted = deleted.has(index);
    return { matches: matches[index], alternatives, newer, earlier: sourceDeleted ? [] : rest, undated: sourceDeleted ? rest : [], sourceDeleted, single, unread: unreadAt !== null, unchecked, suggestion, newest,
      /** A run that could not be read may be newer still, so `newest` must not be called that. */
      newestInDoubt: !!newest && mayFollow(newest) };
  });
}

export type Choices = ReturnType<typeof candidateChoices>[number];
export interface Selection {
  runId: string;
  updatedAt: number;
  outputSpanId: string;
  checked?: { input: "exact" | "different" | "unavailable"; responseBytes: number | null; snapshotTag: string };
}

type RunTimes = ReadonlyMap<string, { startedAt: number; updatedAt: number }>;

/** Runs outside the scanned window have no match row, so compare them with the source here, by the rule the scan uses. */
function ageHint(item: DatasetCase, choice: Choices, runId: string, runs: RunTimes): string {
  const earlier = " · earlier run cannot show a fix", undated = " · may be older than the source";
  if (choice.earlier.some(match => match.runId === runId)) return earlier;
  if (choice.undated.some(match => match.runId === runId)) return undated;
  if (item.sourceRunId === null || item.sourceRunId === runId || choice.matches.some(match => match.runId === runId)) return "";
  const { startedAt } = runs.get(runId)!, finished = runs.get(item.sourceRunId)?.updatedAt;
  if (finished !== undefined) return startedAt <= finished ? earlier : "";
  return item.sourceCapturedAt !== null && startedAt > item.sourceCapturedAt ? "" : undated;
}

export function selectionStatus(item: DatasetCase, choice: Choices, selection: Selection | undefined, runs: RunTimes, ready: boolean) {
  if (selection) {
    const run = runs.get(selection.runId);
    if (!run) return "Run unavailable · choose another";
    if (run.updatedAt !== selection.updatedAt) return "Run changed · preview again";
    if (selection.checked?.input === "different") return "Input differs · grading will be inconclusive";
    if (selection.checked?.input === "unavailable") return "Input unavailable";
    const hint = ageHint(item, choice, selection.runId, runs);
    if (selection.checked?.input === "exact") return (selection.checked.responseBytes === null ? "Check response" : "Exact input") + hint;
    const match = choice.matches.find(row => row.runId === selection.runId);
    if (match?.updatedAt !== selection.updatedAt) return "Preview to verify input";
    if (selection.outputSpanId) return "Exact input · custom response" + hint;
    if (choice.newest?.runId === selection.runId && (choice.newer.length > 1 || choice.newestInDoubt)) {
      return choice.newestInDoubt ? "Exact input · a newer run could not be read" : `Newest of ${choice.newer.length} matching runs`;
    }
    return (match.responseBytes === null ? "Exact input · check response" : "Exact input") + hint;
  }
  if (item.input === null) return "Case input unavailable";
  if (!ready) return "Choose manually";
  const unread = choice.unread ? " · another run could not be checked" : "";
  if (choice.suggestion) return "1 exact match" + unread;
  if (choice.newer.length > 1) return `${choice.newer.length} exact matches · choose one` + unread;
  if (choice.unchecked) return `A ${choice.single || item.sourceRunId !== null && !choice.sourceDeleted ? "newer" : "recent"} run could not be checked · choose manually`;
  if (choice.single) return runs.get(choice.single.runId)?.updatedAt === choice.single.updatedAt ? "Check response manually" : "Run changed · refresh";
  if (choice.earlier.length) return `${choice.earlier.length > 1 ? "Only earlier runs match" : "Only an earlier run matches"} · choose manually`;
  if (choice.undated.length) return `${choice.undated.length > 1 ? "Matches" : "The match"} may be older than the deleted source · choose manually`;
  return choice.matches.length ? "Only source runs match" : "No recent match";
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
