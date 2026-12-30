import { createHmac, randomBytes } from "node:crypto";
import { getDrizzleDb } from "../db";
import { isSampleRun } from "../sample-runs";
import { judgeResponseBytes } from "./judge-request";
import { loadSnapshot } from "./loader";
import { normalizeEvaluationInput, type CandidatePreview, type DatasetCase, type Snapshot } from "./protocol";
import { PROMPT_ONLY_SQL } from "./prompt-run-evidence";
import { batchPasses, getExperiment, getRevision } from "./store";
import { EvaluationError, fields, object, parseId } from "./validation";

const MAX_RECENT_RUNS = 64;

// Trace timestamps can repeat. Bind approval to the actual evidence without publishing a guessable answer digest.
const snapshotKey = randomBytes(32);
/** Whether calls were compared with their declaration depends on the checks, so it says nothing about the evidence. */
export function snapshotTag({ spanCount: _notInOlderSnapshots, otherRequests: _compared, ...snapshot }: Snapshot): string {
  const tools = snapshot.tools.map(({ declared: _compared, ...tool }) => tool);
  return createHmac("sha256", snapshotKey).update(JSON.stringify({ ...snapshot, tools, capturedAt: 0 })).digest("hex");
}

function requestedRuns(raw: unknown, hash: string, caseCount: number): string[] {
  const selection = object(raw, "capture selection");
  fields(selection, ["datasetHash", "runIds"], "capture selection");
  if (typeof selection.datasetHash !== "string" || !Array.isArray(selection.runIds) || !caseCount || selection.runIds.length !== caseCount) {
    throw new EvaluationError("Choose one captured run per saved case");
  }
  if (selection.datasetHash !== hash) throw new EvaluationError("The selected revision changed", 409);
  const ids = selection.runIds.map(parseId);
  if (new Set(ids).size !== ids.length) throw new EvaluationError("Each captured run must be distinct");
  return ids;
}

/** The runs a baseline used, with the time after which a run can be newer than all of them. Every pass counts. */
interface BaselineRuns { ids: ReadonlySet<string>; after: ReadonlyMap<string, number> }
function baselineRuns(datasetId: string, experimentId: string): BaselineRuns {
  const experiment = getExperiment(experimentId);
  if (experiment.datasetId !== datasetId) throw new EvaluationError("The baseline belongs to another dataset");
  const results = (experiment.batch ? batchPasses(experiment.batch.id) : [experiment]).flatMap(pass => pass.results);
  const finished = finishTimes(results.map(result => result.runId)), after = new Map<string, number>();
  // The time of grading stands in for a deleted run. It is later, so it can only withhold a suggestion.
  for (const { caseId, runId, snapshot } of results) after.set(caseId, Math.max(after.get(caseId) ?? -Infinity, finished.get(runId) ?? snapshot.capturedAt));
  return { ids: new Set(results.map(result => result.runId)), after };
}
function finishTimes(runIds: readonly string[]): ReadonlyMap<string, number> {
  const ids = [...new Set(runIds)];
  const rows = getDrizzleDb().$client.query(`SELECT id, last_updated_at updatedAt FROM runs WHERE id IN (${ids.map(() => "?").join(",")})`)
    .all(...ids) as Array<{ id: string; updatedAt: number }>;
  return new Map(rows.map(row => [row.id, row.updatedAt]));
}
/** For each case, the time after which a run can show a change from its source and baseline, and whether that source is gone. */
function sourceTimes(cases: readonly DatasetCase[], baseline: BaselineRuns | null): Array<{ after: number; deleted: boolean }> {
  const finished = finishTimes(cases.flatMap(item => item.sourceRunId ?? []));
  return cases.map(({ id, sourceRunId, sourceCapturedAt }) => {
    const graded = baseline?.after.get(id) ?? -Infinity;
    if (sourceRunId === null) return { after: graded, deleted: false };
    const at = finished.get(sourceRunId);
    // sourceCapturedAt is when the case was saved. It is later than a deleted source, so it can only withhold a suggestion.
    return { after: Math.max(at ?? sourceCapturedAt ?? Infinity, graded), deleted: at === undefined };
  });
}
/** One consistent read. Never send the inputs, answers or unrelated run IDs back to the caller. */
export function previewCandidates(datasetId: string, version: number, selection?: unknown, baselineId?: string): CandidatePreview {
  const db = getDrizzleDb();
  return db.transaction(() => {
    const revision = getRevision(datasetId, version);
    const casesByInput = new Map<string, number[]>();
    revision.cases.forEach((item, index) => {
      if (item.input === null) return;
      const key = normalizeEvaluationInput(item.input);
      const indexes = casesByInput.get(key) ?? [];
      indexes.push(index);
      casesByInput.set(key, indexes);
    });

    const ids = selection === undefined ? null : requestedRuns(selection, revision.hash, revision.cases.length);
    // A prompt never ran the agent, and one prompt run could otherwise take most of the places.
    const scope = ids ? `WHERE id IN (${ids.map(() => "?").join(",")})` : `WHERE NOT ${PROMPT_ONLY_SQL} ORDER BY last_updated_at DESC, rowid DESC LIMIT ?`;
    const recent = db.$client.query(`SELECT CASE WHEN length(CAST(id AS BLOB)) <= 512 THEN id END id,
      started_at startedAt, last_updated_at updatedAt, CASE WHEN length(CAST(metadata AS BLOB)) <= 8192 THEN metadata END metadata,
      COALESCE(length(CAST(metadata AS BLOB)) > 8192, 0) withheld
      FROM runs ${scope}`)
      .all(...(ids ?? [MAX_RECENT_RUNS + 1])) as Array<{ id: string | null; startedAt: number; updatedAt: number; metadata: string | null; withheld: number }>;
    const metadataBytes = recent.reduce((sum, row) => sum + Buffer.byteLength(row.metadata ?? ""), 0);
    const budget = { remainingSpans: 2048, remainingBytes: 4 * 1024 * 1024 - metadataBytes };
    const baseline = baselineId === undefined ? null : baselineRuns(datasetId, baselineId);
    const sources = sourceTimes(revision.cases, baseline);
    const result: CandidatePreview = {
      datasetId, version, hash: revision.hash, inspected: Math.min(recent.length, MAX_RECENT_RUNS),
      hasMore: recent.length > MAX_RECENT_RUNS, unavailable: 0, samples: 0, uncheckedAt: sources.map(() => null), uncheckedStartedAt: sources.map(() => null),
      deletedSourceCaseIndexes: sources.flatMap((source, index) => source.deleted ? [index] : []), matches: [],
    };
    const sourceIds = new Set(revision.cases.map(item => item.sourceRunId));
    const unchecked = ({ id, startedAt, updatedAt }: (typeof recent)[number]) => {
      result.unavailable++;
      // A source run is never a candidate, so leaving it unread hides nothing.
      if (id !== null && (sourceIds.has(id) || baseline?.ids.has(id))) return;
      sources.forEach((source, index) => {
        if (!source.deleted && startedAt <= source.after) return;
        result.uncheckedAt[index] = Math.max(result.uncheckedAt[index] ?? updatedAt, updatedAt);
        // Without a start, the end can only leave more in doubt.
        const started = Number.isSafeInteger(startedAt) ? startedAt : updatedAt;
        result.uncheckedStartedAt[index] = Math.max(result.uncheckedStartedAt[index] ?? started, started);
      });
    };
    for (const row of recent.slice(0, MAX_RECENT_RUNS)) {
      const { id, startedAt, updatedAt, metadata, withheld } = row;
      if (id === null || !Number.isSafeInteger(updatedAt) || withheld) { unchecked(row); continue; }
      if (isSampleRun({ id, metadata })) { result.samples++; continue; }
      if (ids === null && baseline?.ids.has(id)) continue;
      try {
        const snapshot = loadSnapshot(id, undefined, budget);
        if (ids === null && snapshot.origin === "promptRun") continue;
        if (snapshot.input === null) { result.unavailable++; continue; }
        const caseIndexes = casesByInput.get(normalizeEvaluationInput(snapshot.input));
        if (!caseIndexes) continue;
        result.matches.push({ runId: id, updatedAt, caseIndexes, newerCaseIndexes: caseIndexes.filter(index => startedAt > sources[index].after),
          responseBytes: judgeResponseBytes(snapshot), snapshotTag: snapshotTag(snapshot), startedAt });
      } catch (error) {
        if (!(error instanceof EvaluationError)) throw error;
        unchecked(row);
      }
    }
    return result;
  });
}
