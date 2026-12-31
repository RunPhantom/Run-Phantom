import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { assertPriced, consentedJudge, type CallCounter, type Judge } from "./judge-consent";
import { estimateJudges, missingKey, planCheck, type JudgedCase } from "./judge-estimate";
import { NO_ANSWER_RECORDED } from "./judge-usage";
import type { JudgeAgreement, JudgeConsent, JudgeTrial, JudgeTrialPreview, RubricRule, Status } from "./protocol";
import type { SpendLedger } from "./spend";
import * as store from "./store";
import { fields, object, parseId, parseJudgeConsent, parseRule } from "./validation";
import { array, EvaluationError } from "./validation-primitives";

export const MAX_TRIAL_CASES = 50, MAX_TRIALS = 50, MAX_TRIAL_EXPERIMENTS = 20;
const PARALLEL = 3, NOT_JUDGED = "Not judged yet";
type Skip = JudgeTrialPreview["skipped"][number]["reason"];
interface TrialCase extends JudgedCase { experimentId: string; human: "pass" | "fail"; before: Status }
interface Selection { rule: RubricRule; experimentIds: string[] }
interface ActiveTrial { id: string; abort: AbortController; stopAs: "cancelled" | "interrupted"; done: Promise<void> }
interface StoredTrial { trial: JudgeTrial; experimentIds: string[]; consent: JudgeConsent }

function parseSelection(obj: Record<string, unknown>): Selection {
  const rule = parseRule(obj.rule);
  if (rule.kind !== "rubric") throw new EvaluationError("Only a judge check can be tried");
  const experimentIds = array(obj.experimentIds, "experiments", MAX_TRIAL_EXPERIMENTS, 1).map(parseId);
  if (new Set(experimentIds).size !== experimentIds.length) throw new EvaluationError("Choose each experiment once");
  return { rule, experimentIds };
}

/** Reviewed cases whose only check was a judge. A person rates the whole case, so with more checks the rating says nothing about one of them. */
function selectCases({ rule, experimentIds }: Selection): { cases: TrialCase[]; skipped: Map<Skip, number> } {
  const cases: TrialCase[] = [], skipped = new Map<Skip, number>();
  const skip = (reason: Skip) => { skipped.set(reason, (skipped.get(reason) ?? 0) + 1); };
  for (const experimentId of experimentIds) {
    const experiment = store.getExperiment(experimentId);
    if (experiment.status !== "completed") throw new EvaluationError(`${experiment.name} has not finished`, 409);
    const ratings = new Map<string, "pass" | "fail">();
    // Newest first, so the first rating of a case is the one that counts.
    for (const { caseId, rating } of store.listReviews(experimentId)) if (!ratings.has(caseId)) ratings.set(caseId, rating);
    for (const { caseId, caseName, checks, snapshot, inputMatch, case: item } of experiment.results) {
      if (!item.rules.some(saved => saved.kind === "rubric")) continue;
      const human = ratings.get(caseId);
      if (item.rules.length !== 1) { skip("severalChecks"); continue; }
      if (!human) { skip("notReviewed"); continue; }
      if (inputMatch !== "match") { skip("inputMismatch"); continue; }
      const candidate: TrialCase = { experimentId, caseId, caseName, human, before: checks[0].status, inputMatch, snapshot, case: { ...item, rules: [rule] } };
      if (planCheck(rule, candidate).gap !== null) { skip("evidenceUnavailable"); continue; }
      cases.push(candidate);
    }
  }
  return { cases, skipped };
}

const tagOf = (cases: readonly TrialCase[]): string => createHash("sha256").update(JSON.stringify(cases.map(({ experimentId, caseId, human }) => [experimentId, caseId, human]))).digest("hex");

export function agreement(rows: ReadonlyArray<{ human: "pass" | "fail"; verdict: Status }>): JudgeAgreement {
  const out: JudgeAgreement = { compared: rows.length, agree: 0, falsePass: 0, falseFail: 0, inconclusive: 0 };
  for (const { human, verdict } of rows) out[verdict === "inconclusive" ? "inconclusive" : verdict === human ? "agree" : verdict === "pass" ? "falsePass" : "falseFail"]++;
  return out;
}
const total = (trial: JudgeTrial): void => {
  trial.before = agreement(trial.cases.map(({ human, before }) => ({ human, verdict: before })));
  trial.after = agreement(trial.cases.map(({ human, after }) => ({ human, verdict: after })));
};

export interface JudgeTrials {
  preview(body: unknown): JudgeTrialPreview; start(body: unknown): JudgeTrial; list(): JudgeTrial[]; get(id: string): JudgeTrial; cancel(id: string): Promise<JudgeTrial>;
  beginClear(): Promise<void>; finishClear(): void; close(): Promise<void>;
}
export function createJudgeTrials({ database: db, spend, calls, judge }: { database: Database; spend: SpendLedger; calls: CallCounter; judge?: Judge }): JudgeTrials {
  const parse = (row: { record: string } | null): StoredTrial => { if (!row) throw new EvaluationError("This trial does not exist", 404); return JSON.parse(row.record) as StoredTrial; };
  const read = (id: string) => parse(db.query("SELECT record FROM evaluation_rubric_trials WHERE id=?").get(id) as { record: string } | null);
  /** Never brings back a trial that ended or was cleared. */
  const write = (stored: StoredTrial): boolean => db.query("UPDATE evaluation_rubric_trials SET status=?,record=? WHERE id=? AND status='running'").run(stored.trial.status, JSON.stringify(stored), stored.trial.id).changes === 1;
  const end = (stored: StoredTrial, status: "completed" | "cancelled" | "interrupted") => {
    const { trial } = stored;
    trial.status = status;
    for (const item of trial.cases) if (item.reason === NOT_JUDGED) {
      item.reason = item.sent ? NO_ANSWER_RECORDED : "Stopped before this case";
      if (item.sent && trial.rule.provider !== "local") trial.costUnknownCalls++;
    }
    total(trial); return write(stored);
  };
  for (const row of db.query("SELECT record FROM evaluation_rubric_trials WHERE status='running'").all() as Array<{ record: string }>) end(parse(row), "interrupted");

  let open = true;
  let active: ActiveTrial | null = null;

  async function run(stored: StoredTrial, cases: TrialCase[], abort: AbortController, stopAs: () => "cancelled" | "interrupted"): Promise<void> {
    const { trial } = stored, ask = consentedJudge({ spend, consent: stored.consent, operationId: trial.id, purpose: "rubricTrial", calls, ...(judge ? { judge } : {}) });
    let next = 0;
    const worker = async () => {
      for (let index = next++; index < cases.length && !abort.signal.aborted; index = next++) {
        const { snapshot, case: item } = cases[index];
        const onSend = () => {
          trial.cases[index].sent = true;
          let kept = false;
          try { kept = write(stored); } finally { if (!kept) delete trial.cases[index].sent; }
          if (!kept) throw new EvaluationError("This trial has ended");
        };
        const result = await ask(trial.rule, snapshot, item.input, { signal: abort.signal, onSend, ...(item.expectedAnswer ? { expectedAnswer: item.expectedAnswer } : {}) });
        if (!result.sent && !result.usage) delete trial.cases[index].sent;
        if (result.usage) {
          if (result.usage.costUsd === null) trial.costUnknownCalls++; else trial.costUsd = (trial.costUsd ?? 0) + result.usage.costUsd;
        }
        trial.cases[index].after = result.status; trial.cases[index].reason = result.requirements?.find(answer => answer.met !== "yes")?.note ?? result.reason;
        total(trial);
        if (!abort.signal.aborted && !write(stored)) abort.abort();
      }
    };
    try {
      await Promise.all(Array.from({ length: PARALLEL }, worker));
      end(stored, abort.signal.aborted ? stopAs() : "completed");
    } catch (error) {
      console.error("[runphantom] A rubric trial stopped.", error instanceof Error ? error.message : "");
      // The next start marks it as interrupted when even this write fails.
      try { end(stored, "interrupted"); } catch { /* The database is closed. */ }
    }
  }
  async function stop(stopAs: "cancelled" | "interrupted"): Promise<void> {
    if (!active) return;
    active.stopAs = stopAs; active.abort.abort();
    await active.done;
  }

  return {
    preview(body) {
      const obj = object(body); fields(obj, ["rule", "experimentIds"]);
      const selection = parseSelection(obj);
      const { cases, skipped } = selectCases(selection), estimate = estimateJudges(cases);
      return { eligible: cases.length, skipped: [...skipped].map(([reason, count]) => ({ reason, count })), calls: estimate.calls, estimatedCostUsd: estimate.maximumCostUsd, selectionTag: tagOf(cases), blocked: missingKey(selection.rule), cannotPass: estimate.cannotPass, withoutSystemPrompt: estimate.withoutSystemPrompt };
    },
    start(body) {
      if (!open) throw new EvaluationError("The workspace is being cleared", 409);
      const obj = object(body); fields(obj, ["rule", "experimentIds", "judgeConsent", "operationKey", "selectionTag"]);
      const selection = parseSelection(obj), consent = parseJudgeConsent(obj.judgeConsent), operationKey = parseId(obj.operationKey);
      const saved = db.query("SELECT record FROM evaluation_rubric_trials WHERE operation_key=?").get(operationKey) as { record: string } | null;
      if (saved) {
        const { trial, experimentIds, consent: before } = parse(saved);
        if (JSON.stringify([trial.rule, experimentIds, before]) !== JSON.stringify([selection.rule, selection.experimentIds, consent])) throw new EvaluationError("This operation key belongs to another trial", 409);
        return trial;
      }
      if (active) throw new EvaluationError("Another trial is running. Wait for it or stop it first.", 409);
      assertPriced([selection.rule]);
      const blocked = missingKey(selection.rule);
      if (blocked) throw new EvaluationError(blocked);
      const { cases } = selectCases(selection);
      if (obj.selectionTag !== undefined && obj.selectionTag !== tagOf(cases)) throw new EvaluationError("The reviewed cases changed. Check them again before starting.", 409);
      if (!cases.length) throw new EvaluationError("None of these cases can be used. Review cases whose only check is a judge first.");
      if (cases.length > MAX_TRIAL_CASES) throw new EvaluationError(`A trial holds ${MAX_TRIAL_CASES} reviewed cases, and these experiments have ${cases.length}. Choose fewer experiments.`);
      const trial: JudgeTrial = { id: randomUUID(), createdAt: Date.now(), status: "running", rule: selection.rule, before: agreement([]), after: agreement([]), costUsd: null, costUnknownCalls: 0,
        cases: cases.map(({ experimentId, caseId, caseName, human, before }) => ({ experimentId, caseId, caseName, human, before, after: "inconclusive", reason: NOT_JUDGED })) };
      total(trial);
      const stored: StoredTrial = { trial, experimentIds: selection.experimentIds, consent };
      db.transaction(() => {
        db.query("DELETE FROM evaluation_rubric_trials WHERE id IN (SELECT id FROM evaluation_rubric_trials WHERE status<>'running' ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET ?)").run(MAX_TRIALS - 1);
        db.query("INSERT INTO evaluation_rubric_trials(id,operation_key,status,record,created_at) VALUES(?,?,'running',?,?)").run(trial.id, operationKey, JSON.stringify(stored), trial.createdAt);
      }).immediate();
      const abort = new AbortController(), job: ActiveTrial = { id: trial.id, abort, stopAs: "cancelled", done: Promise.resolve() };
      const answer = structuredClone(trial);
      active = job;
      job.done = run(stored, cases, abort, () => job.stopAs).finally(() => { if (active === job) active = null; });
      return answer;
    },
    list: () => (db.query("SELECT record FROM evaluation_rubric_trials ORDER BY created_at DESC,rowid DESC").all() as Array<{ record: string }>).map(row => parse(row).trial),
    get: id => read(parseId(id)).trial,
    async cancel(id) {
      const { trial } = read(parseId(id));
      // Wait for the calls in flight, because their cost belongs in the record.
      if (trial.status === "running" && active?.id === id) await stop("cancelled");
      return read(id).trial;
    },
    async beginClear() { open = false; await stop("cancelled"); },
    finishClear() { open = true; },
    async close() { open = false; await stop("interrupted"); },
  };
}
