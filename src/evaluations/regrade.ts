import { randomUUID } from "node:crypto";
import { readsTools } from "./checks";
import { evaluatorVersion } from "./evaluator-versions";
import { isNeverAsked, judgeGap } from "./judge";
import { judgeInputs } from "./judge-request";
import { planCheck } from "./judge-estimate";
import { snapshotTag } from "./candidates";
import { loadSnapshot } from "./loader";
import { normalizeEvaluationInput, type Assignment, type CaseResult, type DatasetCase, type DatasetRevision, type Experiment, type MissingCase, type RegradePlan, type RegradeRequest, type Rule, type RuleResult, type Snapshot } from "./protocol";
import { evaluateRule, UNPROVEN_TOOLS } from "./rules";
import { endingUnknown, UNKNOWN_ENDING, withholdPass } from "./run-ending";
import { stepsConfirmed } from "./tool-evidence";
import { EvaluationRefusal, listNames } from "./refusal";
import { pendingCase, type EvaluationService, type PreparedExperiment } from "./service";
import { withoutLongResults } from "./snapshot-extras";
import * as store from "./store";
import { boundedText, EvaluationError, fields, object, parseAssignments, parseId, parseJudgeConsent, parseVersion } from "./validation";

type Mode = RegradeRequest["mode"];
type PlannedCase = RegradePlan["cases"][number];
const INPUT_CHANGED = "The input changed after this case ran, so the saved run answers another question.";

export function parseRegradeRequest(value: unknown): RegradeRequest {
  const body = object(value, "regrade");
  fields(body, ["name", "version", "mode", "assignments", "judgeConsent", "reuseJudgeResults", "allowMissing", "acceptFailures"], "regrade");
  if (body.mode !== "rules" && body.mode !== "unfinished") throw new EvaluationError("mode must be rules or unfinished");
  for (const name of ["reuseJudgeResults", "allowMissing", "acceptFailures"]) if (Object.hasOwn(body, name) && body[name] !== true) throw new EvaluationError(`${name} must be true or left out`);
  return { name: boundedText(body.name, "experiment name"), version: parseVersion(body.version), mode: body.mode,
    ...(Object.hasOwn(body, "assignments") ? { assignments: parseAssignments(body.assignments) } : {}),
    ...(Object.hasOwn(body, "judgeConsent") ? { judgeConsent: parseJudgeConsent(body.judgeConsent) } : {}),
    ...(body.reuseJudgeResults ? { reuseJudgeResults: true } : {}), ...(body.allowMissing ? { allowMissing: true } : {}), ...(body.acceptFailures ? { acceptFailures: true } : {}) };
}

const sameInput = (a: string | null, b: string | null) => a !== null && b !== null && normalizeEvaluationInput(a) === normalizeEvaluationInput(b);
const isJudge = (rule: Rule) => rule.kind === "rubric";

/** A recorded call stays a fact, even where the old evidence cannot show that no other call was missed. */
const hasFailed = (item: DatasetCase, { checks, snapshot }: CaseResult) => checks.some(check => check.status === "fail") || item.rules.some(rule => !isJudge(rule) && evaluateRule(rule, snapshot).status === "fail");
const wasJudged = (item: DatasetCase, { checks }: CaseResult) => item.rules.some(isJudge) && checks.some(check => check.source === "llm");

/**
 * Saved runs from before the ending was recorded can still be read again. The ending counts only if the trace still
 * holds what was graded, because later steps would describe another ending.
 */
function withEnding(result: CaseResult): CaseResult {
  const { snapshot, runId } = result;
  if (!endingUnknown(snapshot)) return result;
  try {
    const now = loadSnapshot(runId, snapshot.output.source === "selected" ? snapshot.output.spanId ?? undefined : undefined);
    const graded = ({ complete, input, output: { value, spanId }, tools, metrics }: Snapshot) => JSON.stringify([complete, input, value, spanId, tools.map(tool => [tool.spanId, tool.name, tool.startedAt, tool.endedAt, tool.error]), metrics]);
    return graded(now) === graded(snapshot) ? { ...result, snapshot: { ...snapshot, ending: now.ending } } : result;
  } catch { return result; }
}

/** Whether one saved run can still answer the checks of `item`. */
function savedEvidence(item: DatasetCase, saved: CaseResult): Pick<PlannedCase, "evidence" | "reason"> {
  const { snapshot } = saved;
  if (!sameInput(item.input, snapshot.input)) {
    return item.input !== null && saved.case.input !== null && !sameInput(item.input, saved.case.input) ? { evidence: "inputChanged", reason: INPUT_CHANGED }
      : { evidence: "needsRun", reason: "The saved run did not record this input." };
  }
  if (!snapshot.complete) return { evidence: "needsRun", reason: "The saved run has no recorded end." };
  const checks = item.rules.filter(rule => !isJudge(rule)).map(rule => ({ rule, check: evaluateRule(rule, snapshot, { frozenEvidence: true }) }));
  // One failed check settles the case, so there is no gap that another run could fill.
  if (checks.some(({ check }) => check.status === "fail")) return { evidence: "frozen", reason: null };
  const unknown = checks.filter(({ check }) => check.status === "inconclusive");
  if (!unknown.length) return endingUnknown(snapshot) ? { evidence: "needsRun", reason: UNKNOWN_ENDING } : { evidence: "frozen", reason: null };
  const old = !stepsConfirmed(snapshot) && unknown.some(({ rule }) => readsTools(rule));
  return { evidence: "needsRun", reason: old ? UNPROVEN_TOOLS : unknown[0].check.reason };
}

/** Everything a chain of regrades started from, nearest first. It ends early when one of them was removed. */
function ancestors(experiment: Experiment): Experiment[] {
  const chain: Experiment[] = [], seen = new Set([experiment.id]);
  for (let next = experiment.derivedFrom?.experimentId; next && !seen.has(next); next = chain.at(-1)?.derivedFrom?.experimentId) {
    seen.add(next);
    try { chain.push(store.getExperiment(next)); } catch (cause) { if (cause instanceof EvaluationError && cause.status === 404) break; throw cause; }
  }
  return chain;
}
interface Source { requested: Experiment; passes: Experiment[]; revision: DatasetRevision; plan: RegradePlan }

/**
 * A judge that answered is not asked again, and neither is one that this saved evidence can never reach. Everything else
 * that stayed open, such as a limit, a timeout or a missing key, can end differently the next time.
 */
function finishedJudge(rule: Rule, check: RuleResult | undefined, { snapshot, case: { input, expectedAnswer } }: CaseResult): check is RuleResult {
  if (!check || rule.kind !== "rubric" || check.source !== "llm" || check.evaluatorVersion !== evaluatorVersion(rule)) return false;
  if (check.status !== "inconclusive" || check.score !== null || check.requirements !== undefined) return true;
  return judgeGap(rule, snapshot, input, expectedAnswer) !== null;
}
export function hasUnfinishedChecks({ status, error, results }: Experiment): boolean {
  return status === "cancelled" || status === "completed" && (error !== null || results.some(result => result.inputMatch === "match"
    && result.case.rules.some((rule, index) => rule.kind === "rubric" && !finishedJudge(rule, result.checks[index], result))));
}

function readSource(id: string, version: number, mode: Mode): Source {
  const requested = store.getExperiment(parseId(id)), revision = store.getRevision(requested.datasetId, version);
  if (mode === "unfinished" && version !== requested.datasetVersion) throw new EvaluationError("Unfinished checks are retried on the revision they started with");
  if (version < requested.datasetVersion) throw new EvaluationError(`This experiment used revision ${requested.datasetVersion}. Regrade it on that revision or a later one.`, 409);
  if (version === requested.datasetVersion && revision.hash !== requested.datasetHash) throw new EvaluationError("The saved revision does not match this experiment", 409);
  const passes = (requested.batch ? store.batchPasses(requested.batch.id) : [requested]).map(pass => ({ ...pass, results: pass.results.map(withEnding) }));
  if (requested.batch && passes.length !== requested.batch.passes) throw new EvaluationError("Some passes of this batch are missing.", 409);
  if (passes.some(({ status }) => status === "queued" || status === "running" || status === "cancelled" && mode === "rules")) {
    throw new EvaluationError("Wait for the experiment to finish before regrading it.", 409);
  }
  if (mode === "unfinished" && !passes.some(hasUnfinishedChecks)) throw new EvaluationError("Every check of this experiment finished.", 409);

  const rank = { frozen: 0, needsRun: 1, inputChanged: 2, newCase: 3 } as const;
  let calls = 0, cost: number | null = 0, ceiling: number | null = 0;
  const cannotPass: RegradePlan["judge"]["cannotPass"] = [];
  const targets = new Map<string, RegradePlan["judge"]["targets"][number]>();
  const receives = (rule: Rule) => {
    if (rule.kind !== "rubric") return;
    const known = targets.get(rule.provider)?.sends ?? [];
    targets.set(rule.provider, { provider: rule.provider, sends: [...new Set([...known, ...judgeInputs(rule, evaluatorVersion(rule))])] });
  };
  const cases = revision.cases.map((item): PlannedCase => {
    let worst: Pick<PlannedCase, "evidence" | "reason"> = { evidence: "frozen", reason: null }, rulesChanged = false;
    for (const pass of passes) {
      const saved = pass.results.find(result => result.caseId === item.id), left = pass.partial?.missing.find(missing => missing.caseId === item.id);
      const found = saved ? savedEvidence(item, saved) : left && left.reason !== "newCase" ? { evidence: "needsRun" as const, reason: "This case had no run." } : { evidence: "newCase" as const, reason: null };
      if (rank[found.evidence] > rank[worst.evidence]) worst = found;
      // A run can still be added to this case, and its judge then receives that run. Prompt runs take no other runs.
      if (requested.origin !== "promptRun" && (!saved || !sameInput(item.input, saved.snapshot.input))) item.rules.forEach(receives);
      if (!saved) continue;
      rulesChanged ||= JSON.stringify(saved.case.rules) !== JSON.stringify(item.rules);
      if (!sameInput(item.input, saved.snapshot.input)) continue;
      item.rules.forEach((rule, index) => {
        const before = saved.checks[index];
        if (rule.kind !== "rubric" || isNeverAsked(rule, saved.snapshot, item) || endingUnknown(saved.snapshot) || mode === "unfinished" && finishedJudge(rule, before, saved)) return;
        calls++;
        receives(rule);
        // The same question cost this much before. Without that, no number is better than a guess.
        const known = JSON.stringify(saved.case.rules[index]) === JSON.stringify(rule) ? before?.usage?.costUsd ?? null : null;
        cost = cost === null || known === null ? null : cost + known;
        // The same request as a real call, so a limit made from this covers every one of them. A check that sends nothing costs nothing.
        const most = planCheck(rule, { ...saved, case: item, inputMatch: "match" });
        if (most.gap === null && most.missing) cannotPass.push({ caseId: item.id, caseName: item.name, check: index, reason: most.missing });
        ceiling = ceiling === null || most.gap === null && most.ceiling === null ? null : ceiling + (most.gap === null ? most.ceiling! : 0);
      });
    }
    const saved = requested.results.find(result => result.caseId === item.id);
    return { caseId: item.id, caseName: item.name, ...worst, rulesChanged, acceptsRun: worst.evidence !== "frozen" && passes.length === 1 && !(saved && sameInput(item.input, saved.snapshot.input) && (hasFailed(item, saved) || wasJudged(item, saved))) };
  });
  const present = new Set(revision.cases.map(item => item.id));
  // Names that an earlier regrade already removed stay, or a second one would hide them. A case that came back under its own ID is no longer removed.
  const before = [...requested.derivedFrom?.removedCases ?? []], earlier = before.length ? ancestors(requested) : [];
  for (const { id } of revision.cases) if (!requested.results.some(result => result.caseId === id) && !requested.partial?.missing.some(item => item.caseId === id)) {
    const known = earlier.flatMap(source => source.results.filter(result => result.caseId === id))[0], at = known ? before.indexOf(known.caseName) : -1;
    if (at >= 0) before.splice(at, 1);
  }
  const removedCases = [...before, ...[...requested.results, ...requested.partial?.missing ?? []].filter(item => !present.has(item.caseId)).map(item => item.caseName)];
  return { requested, passes, revision, plan: { experimentId: requested.id, datasetId: requested.datasetId, fromVersion: requested.datasetVersion, toVersion: version, toHash: revision.hash, cases, removedCases,
    judge: { calls, estimatedCostUsd: calls ? cost : 0, maximumCostUsd: ceiling === null ? null : ceiling / 1_000_000, targets: [...targets.values()], cannotPass } } };
}

export function planRegrade(id: string, version?: number, mode: Mode = "rules"): RegradePlan {
  return readSource(id, version ?? store.getRevision(store.getExperiment(parseId(id)).datasetId).version, mode).plan;
}

/**
 * A run that completes the approved baseline. It stands for the same version of the agent, so for the same input it must
 * pass every check that the saved run passed, in the form the check had then. Editing a check never resets that proof.
 */
function assignedCase(item: DatasetCase, assignment: Assignment, saved: CaseResult | undefined): CaseResult {
  let snapshot: Snapshot;
  try { snapshot = loadSnapshot(assignment.runId, assignment.outputSpanId, undefined, assignment.expectedUpdatedAt); }
  catch (cause) {
    if (cause instanceof EvaluationError && cause.status === 404) throw new EvaluationError(`The run chosen for ${listNames([item.name])} no longer exists. Choose another run.`, 409);
    throw cause;
  }
  if (assignment.expectedSnapshotTag !== undefined && snapshotTag(snapshot) !== assignment.expectedSnapshotTag) {
    throw new EvaluationError("Selected evidence changed. Preview the run again before starting.", 409);
  }
  if (snapshot.origin !== undefined) throw new EvaluationError("A prompt run cannot stand in for a run of your agent", 409);
  if (saved && sameInput(item.input, saved.snapshot.input)) {
    const name = listNames([item.name]), { checks, case: { rules } } = saved, code = item.rules.filter(rule => !isJudge(rule));
    if (hasFailed(item, saved)) {
      throw new EvaluationError(`The saved run for ${name} already failed a check, and another run cannot replace it. Start a new experiment and approve that one instead.`, 409);
    }
    if (wasJudged(item, saved)) {
      throw new EvaluationError(`A model judge passed the saved run for ${name}, and another run could be judged differently. Start a new experiment and approve that one instead.`, 409);
    }
    const passed = [...rules.filter((rule, index) => !isJudge(rule) && checks[index]?.status === "pass"), ...code.filter(rule => evaluateRule(rule, saved.snapshot, { frozenEvidence: true }).status === "pass")];
    if (passed.some(rule => evaluateRule(rule, snapshot).status !== "pass")) {
      throw new EvaluationError(`The chosen run for ${name} does not pass a check that the saved run passed. Choose another run.`, 409);
    }
  }
  return pendingCase(item, assignment.runId, snapshot);
}
/** False also when a judge has not answered yet. */
const surelyPasses = ({ inputMatch, snapshot, case: { rules } }: CaseResult) => inputMatch === "match" && rules.every(rule => !isJudge(rule) && evaluateRule(rule, snapshot).status === "pass");

/** Whether a new load of the assigned run would freeze the same evidence. A deleted run can no longer give another answer. */
function isUnchanged({ runId, outputSpanId }: Assignment, saved: Snapshot): boolean {
  try { const run = loadSnapshot(runId, outputSpanId), tag = snapshotTag(saved); return snapshotTag(run) === tag || snapshotTag(withoutLongResults(run)) === tag; }
  catch (cause) { if (cause instanceof EvaluationError && cause.status === 404) return true; throw cause; }
}
/**
 * The same request again must not start a second regrade. Anything that could change the result makes it another request.
 * Only the newest regrade counts: `approved` stands for that one, so going back to an earlier choice has to become the newest again.
 */
function findSame({ requested, revision }: Source, request: RegradeRequest): string | null {
  const gate = JSON.stringify(store.datasetSettings(requested.datasetId).gate), assigned = new Map(request.assignments?.map(item => [item.caseId, item]));
  for (const summary of store.listExperiments()) {
    if (summary.derivedFrom?.experimentId !== requested.id || summary.derivedFrom.mode !== request.mode || summary.datasetVersion !== request.version || summary.datasetHash !== revision.hash) continue;
    if (summary.name !== request.name || summary.status === "cancelled" || summary.error !== null || JSON.stringify(summary.gate ?? null) !== gate
      || JSON.stringify(summary.judgeConsent ?? null) !== JSON.stringify(request.judgeConsent ?? null)) return null;
    // A rule can have become stricter since. A saved pass that the same evidence no longer gives must not come back.
    const holds = ({ caseId, snapshot, checks, case: { rules } }: CaseResult) => checks.every((check, index) => check.status !== "pass" || (isJudge(rules[index]) ? withholdPass(check, snapshot, true)
      : evaluateRule(rules[index], snapshot, !assigned.has(caseId) || endingUnknown(snapshot) || !snapshot.earlierText ? { frozenEvidence: true } : {})).status === "pass");
    const { batch } = summary;
    if (batch) {
      const all = store.batchPasses(batch.id);
      if (all.length !== batch.passes || all.some(pass => pass.status === "cancelled" || pass.error !== null || !pass.results.every(holds))) return null;
    }
    const { results } = store.getExperiment(summary.id), before = new Map(requested.results.map(result => [result.caseId, result.runId]));
    return results.every(holds) && results.every(({ caseId, runId, snapshot, checks, case: { rules } }) => {
      const choice = assigned.get(caseId);
      const same = choice ? runId === choice.runId && (choice.outputSpanId === undefined ? snapshot.output.source !== "selected" : snapshot.output.source === "selected" && snapshot.output.spanId === choice.outputSpanId) && isUnchanged(choice, snapshot) : runId === before.get(caseId);
      return same && checks.every((check, index) => check.evaluatorVersion === evaluatorVersion(rules[index]) && (request.mode === "unfinished" || request.reuseJudgeResults || !check.reusedFrom));
    }) && [...assigned.keys()].every(caseId => results.some(result => result.caseId === caseId)) ? summary.id : null;
  }
  return null;
}

export function startRegrade(service: EvaluationService, id: string, body: unknown): Experiment {
  const request = parseRegradeRequest(body), source = readSource(id, request.version, request.mode), { requested, passes, revision, plan } = source;
  const assigned = new Map(request.assignments?.map(item => [item.caseId, item])), planned = new Map(plan.cases.map(item => [item.caseId, item]));
  if (assigned.size && (request.mode === "unfinished" || passes.length > 1)) throw new EvaluationError("Runs can be added only when regrading one experiment on changed checks");
  // Every case of an approved experiment has a verdict, so what it proved is always on record. For a candidate, another run is another experiment.
  if (assigned.size && store.approvedExperimentId(requested.datasetId) !== requested.id) throw new EvaluationError("Runs can be added only to the approved baseline. Start a new experiment to grade other runs.", 409);
  for (const caseId of assigned.keys()) {
    const item = planned.get(caseId);
    if (!item) throw new EvaluationError("A chosen case is not in this dataset revision");
    if (item.evidence === "frozen") throw new EvaluationError(`${listNames([item.caseName])} already has a usable saved run. Another run cannot replace it.`, 409);
  }
  const repeated = findSame(source, request);
  if (repeated) return store.getExperiment(repeated);

  const without = revision.cases.filter(item => !assigned.has(item.id) && passes.some(pass => !pass.results.some(result => result.caseId === item.id)));
  if (without.length && !request.allowMissing) {
    throw new EvaluationRefusal("missingRuns", `${without.length === 1 ? "1 case has" : `${without.length} cases have`} no run in this experiment: ${listNames(without.map(item => item.name))}.`, without.map(item => item.name));
  }
  // A new batch: the passes of the old one were judged by other checks, and their verdicts must never be counted together.
  const batch = requested.batch && { ...requested.batch, id: randomUUID() };
  // The newest one counts, so a clock that was set back must not put this one behind its source or an earlier regrade.
  const notBefore = Math.max(requested.createdAt + 1, ...store.listExperiments().filter(item => item.derivedFrom?.experimentId === requested.id).map(item => item.createdAt + 1));
  const prepared: Array<{ source: string; experiment: PreparedExperiment }> = [];
  for (const pass of passes) {
    const saved = new Map(pass.results.map(result => [result.caseId, result])), finishedChecks = new Map<string, Array<RuleResult | null>>();
    const results: CaseResult[] = [], missing: MissingCase[] = [];
    for (const item of revision.cases) {
      const before = saved.get(item.id), choice = assigned.get(item.id);
      if (choice) { results.push(assignedCase(item, choice, before)); continue; }
      if (!before) {
        // Only a case the source never knew is new. One that was left out or lost its run must stay visible as that.
        const left = pass.partial?.missing.find(known => known.caseId === item.id);
        missing.push({ caseId: item.id, caseName: item.name, reason: left?.reason ?? "newCase", ...(left?.detail ? { detail: left.detail } : {}) });
        continue;
      }
      results.push(pendingCase(item, before.runId, before.snapshot));
      if (request.mode === "unfinished") finishedChecks.set(item.id, item.rules.map((rule, index) => {
        const check = before.checks[index];
        if (!finishedJudge(rule, check, before)) return null;
        // What was sent and paid belongs to the experiment that asked.
        const { usage: _paidBefore, sent: _sentBefore, ...kept } = check;
        return { ...kept, reusedFrom: check.reusedFrom ?? { experimentId: pass.id, judgedAt: pass.completedAt ?? pass.createdAt } };
      }));
    }
    prepared.push({ source: pass.id, experiment: { name: request.name, notBefore, revision, results, missing, finishedChecks, frozenCaseIds: results.filter(result => !assigned.has(result.caseId)).map(result => result.caseId),
      ...(request.judgeConsent ? { judgeConsent: request.judgeConsent } : {}), ...(request.reuseJudgeResults ? { reuseJudgeResults: true } : {}),
      origin: { derivedFrom: { experimentId: pass.id, mode: request.mode, removedCases: plan.removedCases }, ...(batch ? { batch: { ...batch, pass: pass.batch!.pass } } : {}), ...(pass.origin ? { origin: pass.origin } : {}) } } });
  }
  const added = prepared.flatMap(({ experiment }) => experiment.results.filter(result => assigned.has(result.caseId))), failing = added.filter(result => !surelyPasses(result)).map(result => result.caseName);
  if (failing.length && !request.acceptFailures) {
    throw new EvaluationRefusal("knownFailures", `${failing.length === 1 ? "The added run of 1 case fails or still needs a judge" : `The added runs of ${failing.length} cases fail or still need a judge`}: ${listNames(failing)}. Accept ${failing.length === 1 ? "it" : "them"} to use ${failing.length === 1 ? "it" : "them"} anyway.`, failing);
  }
  // Counted from what will really run: no judge is asked about a run of another input, and an added run needs its own answers.
  const calls = prepared.reduce((sum, { experiment: { results, finishedChecks } }) => sum + results.reduce((own, { caseId, inputMatch, snapshot, case: item }) =>
    own + (inputMatch === "match" ? item.rules.filter((rule, index) => isJudge(rule) && !isNeverAsked(rule, snapshot, item) && !(endingUnknown(snapshot) && !assigned.has(caseId)) && !finishedChecks?.get(caseId)?.[index]).length : 0), 0), 0);
  if (calls && !request.judgeConsent) throw new EvaluationRefusal("needsConsent", `This regrade needs ${calls} model judge ${calls === 1 ? "call" : "calls"}. Allow them with a limit first.`, [], calls);

  // One pass more or less would leave a batch that can never decide anything.
  service.assertRoom(prepared.length);
  const started: Experiment[] = [];
  try { for (const { experiment } of prepared) started.push(service.enqueue(experiment).experiment); }
  catch (cause) { for (const { id } of started) service.cancel(id); throw cause; }
  return started[prepared.findIndex(item => item.source === requested.id)];
}
