import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { COMPARISON_LIMITS, ComparisonError, comparisonTarget, type ComparisonProvider } from "../prompts/comparison-protocol";
import { PromptRegistryError, promptId, type PromptRevision } from "../prompts/protocol";
import { ComparisonProviderError, type createComparisonProviderClient } from "../prompts/providers";
import { createLocalPromptRegistry } from "../prompts/registry";
import { estimateComparisonUsage } from "../prompts/spend-ledger";
import { isStepJudge, readsTools } from "./checks";
import { EVIDENCE_RUBRIC_EVALUATOR_VERSION, evaluatorVersion } from "./evaluator-versions";
import { assertPriced } from "./judge-consent";
import { judgeGap } from "./judge";
import { judgeProblem } from "./judge-estimate";
import { judgeInputs } from "./judge-request";
import { loadSnapshot } from "./loader";
import { checkVariables, fillPrompt, parseVariables, sharedInstructions, type FilledCase } from "./prompt-run-fill";
import { promptRunTrace } from "./prompt-run-trace";
import { PROMPT_RUN_LIMITS as P, type PromptRunPreviewView, type PromptRunView } from "./prompt-runs-protocol";
import { EVALUATION_LIMITS as L, UNAVAILABLE_EVIDENCE, type AgentContext, type CaseResult, type DatasetCase, type DatasetRevision, type JudgeConsent, type PromptRun, type PromptRunPreviewRequest, type PromptRunRequest, type RubricRule, type Snapshot } from "./protocol";
import { pendingCase, type EvaluationService } from "./service";
import { SHARED_SPEND_SQL, worstCaseMicrousd, type SpendLedger, type SpendReservation } from "./spend";
import { sanitizeSnapshotText } from "./snapshot";
import { getRevision } from "./store";
import { parseJudgeConsent } from "./validation";
import { boundedText, error, EvaluationError, fields, number, object, parseId, parseVersion } from "./validation-primitives";

/** What the daemon lends to prompt runs. */
export interface PromptRunHost {
  client: ReturnType<typeof createComparisonProviderClient>;
  ceilings: Readonly<Record<ComparisonProvider, number>>;
  /** Stores a finished call like any other trace. */
  recordTrace(body: Record<string, unknown>): void;
}
type CaseRow = PromptRunView["cases"][number];
type Status = PromptRun["status"];
interface PromptRunRecord {
  name: string; promptName: string; datasetName: string; maxCostUsd: number; request: PromptRunPreviewRequest;
  cases: CaseRow[]; note: string | null; completedAt: number | null;
}
interface Row { id: string; request_digest: string; status: Status; record: string | null; experiment_id: string | null; created_at: number }
interface Plan { prompt: PromptRevision; dataset: DatasetRevision; filled: FilledCase[]; callMicrousd: number[] }
interface Job {
  id: string; abort: AbortController; plan: Plan; request: PromptRunPreviewRequest; name: string; capMicrousd: number;
  judgeConsent: JudgeConsent | undefined; record: PromptRunRecord; open: Set<Promise<void>>;
  /** Reservations without a known outcome. */
  held: Set<string>; stopped: boolean;
}

const STEP_JUDGE = 'It reads tool steps, and a prompt has none. To use it here, turn off "Tool steps and their arguments" in the check.';
const safeName = (text: string) => sanitizeSnapshotText(text).value ?? "[UNAVAILABLE]";
export const PROVIDER_NAMES: Readonly<Record<ComparisonProvider, string>> = { openai: "OpenAI", anthropic: "Anthropic" };
const dollars = (microusd: number) => `$${(microusd / 1_000_000).toFixed(microusd < 10_000 ? 4 : 2)}`;
const REQUEST_FIELDS = ["promptId", "revision", "datasetId", "version", "datasetHash", "target", "options", "variables"];
const isActive = (status: Status) => status === "queued" || status === "running";

function parsePreview(value: Record<string, unknown>): PromptRunPreviewRequest {
  const options = object(value.options, "options"); fields(options, ["maxOutputTokens", "temperature"], "options");
  const maxOutputTokens = number(options.maxOutputTokens, "The answer length", true), temperature = number(options.temperature, "The temperature");
  if (maxOutputTokens < 1 || maxOutputTokens > COMPARISON_LIMITS.outputTokens) error(`The answer length must be between 1 and ${COMPARISON_LIMITS.outputTokens} tokens`);
  if (temperature > 1) error("The temperature must be between 0 and 1");
  return { promptId: promptId(value.promptId), revision: parseVersion(value.revision), datasetId: parseId(value.datasetId), version: parseVersion(value.version),
    datasetHash: boundedText(value.datasetHash, "dataset hash", 64), target: comparisonTarget(value.target), options: { maxOutputTokens, temperature }, variables: parseVariables(value.variables) };
}
function parseStart(value: unknown): PromptRunRequest {
  const body = object(value); fields(body, [...REQUEST_FIELDS, "name", "operationKey", "maxCostUsd", "judgeConsent"]);
  const maxCostUsd = number(body.maxCostUsd, "The cost limit");
  if (maxCostUsd <= 0 || maxCostUsd > P.maxCostUsd) error(`The cost limit must be above zero and at most ${P.maxCostUsd} USD`);
  return { ...parsePreview(body), name: boundedText(body.name, "The name"), operationKey: promptId(body.operationKey), maxCostUsd,
    ...(body.judgeConsent === undefined ? {} : { judgeConsent: parseJudgeConsent(body.judgeConsent) }) };
}
/** The registry and the model list have their own errors, which carry a safe message and a status. */
function translated<T>(work: () => T): T {
  try { return work(); }
  catch (cause) {
    if (cause instanceof ComparisonError) throw new EvaluationError(cause.code === "invalid_request" ? "Choose a model from the list" : cause.message, cause.status);
    if (cause instanceof PromptRegistryError) throw new EvaluationError(cause.message, cause.status);
    throw cause;
  }
}
function failure(cause: unknown, provider: string): string {
  if (!(cause instanceof ComparisonProviderError)) return "The answer could not be used.";
  switch (cause.code) {
    case "timeout": return "No answer arrived within 30 seconds.";
    case "unavailable": return `No ${provider} key is saved.`;
    case "cancelled": return "Stopped before the answer arrived.";
    case "response_limit": return "The answer was too large to keep.";
    case "protected_content": return "The answer contained a key, so it was not kept.";
    case "invalid_response": return "The provider's answer could not be read.";
    case "provider_error": break;
  }
  const status = cause.httpStatus;
  if (status === 401 || status === 403) return `The provider ${provider} rejected the saved key.`;
  if (status === 429) return `The provider ${provider} is limiting requests, or the account has no credit.`;
  return status === null ? `The provider ${provider} could not be reached.` : `The provider ${provider} answered with an error (${status}).`;
}

export class PromptRuns {
  readonly #jobs = new Map<string, Job>();
  #tail: Promise<void> = Promise.resolve();
  #open = true;
  constructor(private readonly context: { database: Database; evaluations: EvaluationService; spend: SpendLedger; host: PromptRunHost }) {
    // A call that was open when the daemon stopped may have been billed, so nothing is sent again.
    for (const row of this.#rows("status IN ('queued','running')")) if (row.record) this.#settleCases(row.id, JSON.parse(row.record) as PromptRunRecord, "interrupted", "Run Phantom restarted");
  }
  #rows(where: string, ...values: string[]): Row[] {
    return this.context.database.query(`SELECT * FROM prompt_runs WHERE ${where} ORDER BY created_at DESC,rowid DESC LIMIT ${P.listed}`).all(...values) as Row[];
  }
  #save(id: string, status: Status, record: PromptRunRecord, experimentId: string | null = null): void {
    this.context.database.query("UPDATE prompt_runs SET status=?,record=?,experiment_id=? WHERE id=? AND status IN ('queued','running')").run(status, JSON.stringify(record), experimentId, id);
  }
  /** For a run that ends early. No case may keep a status that promises more work. */
  #settleCases(id: string, record: PromptRunRecord, status: "cancelled" | "interrupted", what: string): void {
    for (const item of record.cases) {
      if (item.status === "running") Object.assign(item, { status: "failed", reason: `${what} before the answer arrived. This call may have been charged.` });
      if (item.status === "notStarted") Object.assign(item, { status: "notSent", reason: `${what} before this call.` });
    }
    record.completedAt = Date.now(); this.#save(id, status, record);
  }
  #view({ id, status, record, experiment_id, created_at }: Row): PromptRunView {
    const { completedAt, ...saved } = JSON.parse(record!) as PromptRunRecord, { chargedMicrousd, unknownCostCalls } = this.context.spend.operation(id);
    return { id, status, ...saved, costUsd: unknownCostCalls ? null : chargedMicrousd / 1_000_000, costUnknownCalls: unknownCostCalls, chargedUsd: chargedMicrousd / 1_000_000,
      experimentId: experiment_id, createdAt: created_at, completedAt };
  }
  list(promptIdValue?: unknown): PromptRunView[] {
    const rows = promptIdValue === undefined ? this.#rows("record IS NOT NULL") : this.#rows("record IS NOT NULL AND json_extract(record,'$.request.promptId')=?", translated(() => promptId(promptIdValue)));
    return rows.map(row => this.#view(row));
  }
  get(idValue: unknown): PromptRunView {
    const [row] = this.#rows("id=? AND record IS NOT NULL", parseId(idValue));
    if (!row) throw new EvaluationError("Prompt run not found", 404);
    return this.#view(row);
  }

  #plan(request: PromptRunPreviewRequest): Plan {
    const prompt = translated(() => createLocalPromptRegistry(this.context.database).get(request.promptId, request.revision)), dataset = getRevision(request.datasetId, request.version);
    if (dataset.hash !== request.datasetHash) throw new EvaluationError("The dataset changed. Reload it and look at the preview again.", 409);
    if (!dataset.cases.length) error("This dataset has no cases");
    checkVariables(prompt, request.variables);
    const filled = dataset.cases.map(item => fillPrompt(prompt, item, request.variables));
    return { prompt, dataset, filled, callMicrousd: filled.map(({ text }) => text === null ? 0
      : worstCaseMicrousd({ target: request.target, promptBytes: Buffer.byteLength(text), maxOutputTokens: request.options.maxOutputTokens })) };
  }
  #remaining(provider: ComparisonProvider): number {
    const own = this.context.database.query(SHARED_SPEND_SQL).get(provider) as { charge: number; hold: number };
    const other = this.context.database.query("SELECT coalesce(sum(charge_microusd),0)+coalesce(sum(hold_microusd),0) amount,coalesce(max(budget_breach),0) breach FROM prompt_comparison_attempts WHERE provider=?").get(provider) as { amount: number; breach: number };
    return other.breach ? 0 : Math.max(0, this.context.host.ceilings[provider] - own.charge - own.hold - other.amount);
  }
  /** What the experiment will hold, with the longest possible answers. Found out afterwards, this would waste every call. */
  static #frozenBytes({ options }: PromptRunPreviewRequest, { prompt, dataset: { cases } }: Plan, variables: PromptRunPreviewRequest["variables"]): number {
    const instructions = Buffer.byteLength(JSON.stringify(sharedInstructions(prompt, variables)));
    // An experiment that is too large drops the instructions of every case that has no judge to read them.
    const read = (item: DatasetCase) => item.rules.some(rule => evaluatorVersion(rule) === EVIDENCE_RUBRIC_EVALUATOR_VERSION);
    return cases.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify({ case: item, input: item.input })) + options.maxOutputTokens * 6 + (read(item) ? instructions : 0) + 2048, 0);
  }
  #blocked(request: PromptRunPreviewRequest, plan: Plan): string | null {
    const { target: { provider } } = request, { callMicrousd } = plan;
    const name = PROVIDER_NAMES[provider], { client, ceilings } = this.context.host, calls = callMicrousd.filter(amount => amount > 0), remaining = this.#remaining(provider);
    if (!calls.length) return "No case can be filled with this prompt, so there is nothing to send.";
    if (PromptRuns.#frozenBytes(request, plan, request.variables) > L.MAX_FROZEN_EXPERIMENT) return "The inputs of this dataset are too large to grade in one run. Use fewer or shorter cases.";
    try { assertPriced(PromptRuns.#judges(plan, request.variables).asked.flatMap(item => item.rules)); }
    catch (cause) { if (cause instanceof EvaluationError) return `A model judge in this dataset cannot be used. ${cause.message}`; throw cause; }
    if (!client.available(provider)) return `No ${name} key is saved. Add one in Settings, then come back.`;
    if (!ceilings[provider]) return `No spending limit is set for ${name}, so nothing is sent. Start Run Phantom with RUNPHANTOM_COMPARISON_${provider.toUpperCase()}_BUDGET_USD=1 to allow up to 1 USD.`;
    return remaining < Math.min(...calls) ? `The spending limit for ${name} has ${dollars(remaining)} left, which does not cover one call.` : null;
  }
  /** The judge gets the rules that the model was given. Here they are the prompt itself and not a system prompt. */
  static #context(instructions: string | null): AgentContext {
    return { systemPrompt: instructions === null || UNAVAILABLE_EVIDENCE.test(instructions) ? { status: "unreadable", values: [] } : { status: "available", values: [instructions] }, messages: { status: "available", earlier: [], later: [] } };
  }
  /** Which judge checks can be asked, found out with a whole answer of any text, and why the others cannot. */
  static #judges({ prompt, dataset, filled }: Plan, variables: PromptRunPreviewRequest["variables"]) {
    const context = PromptRuns.#context(sharedInstructions(prompt, variables)), hidden = context.systemPrompt.status !== "available";
    const asked: Array<Omit<DatasetCase, "rules"> & { rules: RubricRule[] }> = [], silent = new Map<string, Set<string>>();
    dataset.cases.forEach((item, index) => {
      if (filled[index].text === null) return;
      const snapshot = { version: 1, origin: "promptRun", complete: true, input: item.input, output: { value: "Any answer", complete: true, spanId: null }, tools: [], context } as unknown as Snapshot;
      const rules = item.rules.filter((rule): rule is RubricRule => {
        if (rule.kind !== "rubric") return false;
        const gap = judgeGap(rule, snapshot, item.input, item.expectedAnswer);
        if (gap === null) return true;
        const reason = isStepJudge(rule) ? STEP_JUDGE : hidden && evaluatorVersion(rule) === EVIDENCE_RUBRIC_EVALUATOR_VERSION ? "A part of this prompt is hidden, such as [REDACTED], or looks like a password, so the judge cannot see all of its rules." : gap;
        silent.set(reason, (silent.get(reason) ?? new Set()).add(item.id)); return false;
      });
      if (rules.length) asked.push({ ...item, rules });
    });
    return { asked, silent };
  }
  /** Which model is asked how often, and everything that it receives. */
  static #receivers(rules: readonly RubricRule[]): PromptRunPreviewView["judges"] {
    const judges: PromptRunPreviewView["judges"] = [];
    for (const rule of rules) {
      const { provider, model } = rule, sends = judgeInputs(rule, evaluatorVersion(rule)), known = judges.find(judge => judge.provider === provider && judge.model === model);
      if (known) { known.calls++; known.sends = [...new Set([...known.sends, ...sends])]; } else judges.push({ provider, model, calls: 1, sends });
    }
    return judges;
  }
  preview(value: unknown): PromptRunPreviewView {
    const body = object(value); fields(body, REQUEST_FIELDS);
    const request = translated(() => parsePreview(body)), plan = this.#plan(request), { dataset: { cases }, filled, callMicrousd } = plan;
    const sent = cases.flatMap((item, index) => filled[index].text === null ? [] : [{ caseId: item.id, caseName: item.name, text: filled[index].text }]), warnings: string[] = [];
    if (sent.length > 1 && !Object.values(request.variables).some(variable => variable.from !== "text")) warnings.push("No variable uses the case input, so every case sends the same prompt.");
    const toolCases = cases.filter(item => item.rules.some(rule => readsTools(rule) || rule.kind === "reported")).length;
    if (toolCases) warnings.push(`${toolCases === 1 ? "1 case has" : `${toolCases} cases have`} checks on tools or your own code. A prompt runs neither, so those checks show as Could not check.`);
    const { asked, silent } = PromptRuns.#judges(plan, request.variables), judgeRules = asked.flatMap(item => item.rules);
    for (const [reason, { size }] of silent) warnings.push(`${size === 1 ? "1 case has" : `${size} cases have`} a model judge that is not asked, so it shows as Could not check. ${reason.replace(/\.?$/, ".")}`);
    const problems = new Set(judgeRules.flatMap(rule => judgeProblem(rule) ?? [])), judges = PromptRuns.#receivers(judgeRules);
    for (const problem of problems) warnings.push(`A model judge cannot run now, so its checks will show as Could not check. ${problem.replace(/\.?$/, ".")}`);
    return { cases: cases.length, calls: sent.length, samples: sent.slice(0, P.samples), refused: cases.flatMap((item, index) => filled[index].reason === null ? [] : [{ caseId: item.id, reason: filled[index].reason }]),
      judgeCalls: judgeRules.length, judges,
      lowestCallUsd: sent.length ? Math.min(...callMicrousd.filter(amount => amount > 0)) / 1_000_000 : 0,
      reservedCostUsd: callMicrousd.reduce((sum, amount) => sum + amount, 0) / 1_000_000, providerRemainingUsd: this.#remaining(request.target.provider) / 1_000_000, warnings, blocked: this.#blocked(request, plan) };
  }

  start(value: unknown): PromptRunView {
    if (!this.#open) throw new EvaluationError("Prompt runs are not available while the workspace is cleared", 409);
    const parsed = translated(() => parseStart(value)), { name, operationKey, maxCostUsd, judgeConsent, ...request } = parsed;
    const digest = createHash("sha256").update(JSON.stringify(parsed)).digest("hex"), [known] = this.#rows("operation_key=?", operationKey);
    if (known) {
      if (known.request_digest !== digest) throw new EvaluationError("This request was already used for another prompt run", 409);
      if (!known.record) throw new EvaluationError("This prompt run was removed. Start a new one.", 409);
      return this.#view(known);
    }
    const id = randomUUID(), plan = this.#plan(request), blocked = this.#blocked(request, plan), judged = PromptRuns.#judges(plan, request.variables).asked, capMicrousd = Math.floor(Number((maxCostUsd * 1_000_000).toFixed(3)));
    if (blocked) throw new EvaluationError(blocked, 409);
    const cheapest = Math.min(...plan.callMicrousd.filter(amount => amount > 0));
    if (cheapest > capMicrousd) error(`The cost limit does not cover one call, which can cost up to ${dollars(cheapest)}`);
    // The judge comes after the calls, so a refusal must come before them.
    if (judged.length) this.context.evaluations.chooseJudge(id, judged, { judgeConsent });
    if ([...this.#jobs.values()].filter(job => !job.stopped).length >= P.waiting) throw new EvaluationError("Five prompt runs are already waiting. Wait for one to finish.", 409);
    const record: PromptRunRecord = { name: safeName(name), promptName: plan.prompt.name, datasetName: plan.dataset.datasetName, maxCostUsd, request, note: null, completedAt: null,
      cases: plan.dataset.cases.map((item, index) => ({ caseId: item.id, caseName: item.name, status: plan.filled[index].text === null ? "notSent" : "notStarted", runId: null, reason: plan.filled[index].reason })) };
    const { database } = this.context;
    database.transaction(() => {
      database.query("INSERT INTO prompt_runs(id,operation_key,request_digest,status,record,created_at) VALUES(?,?,?,'queued',?,?)").run(id, operationKey, digest, JSON.stringify(record), Date.now());
      database.query("UPDATE prompt_runs SET record=NULL WHERE record IS NOT NULL AND status NOT IN ('queued','running') AND id NOT IN (SELECT id FROM prompt_runs ORDER BY created_at DESC,rowid DESC LIMIT ?)").run(P.kept);
    }).immediate();
    const job: Job = { id, abort: new AbortController(), plan, request, name, capMicrousd, judgeConsent: judged.length ? judgeConsent : undefined, record, open: new Set(), held: new Set(), stopped: false };
    this.#jobs.set(id, job);
    // A stop may have failed to write its end, so it is written again here.
    this.#tail = this.#tail.then(() => this.#run(job)).then(() => job.stopped ? this.#giveUp(job, "cancelled", "You stopped the run") : undefined).catch((cause: unknown) => {
      console.error("[runphantom] A prompt run stopped unexpectedly:", cause instanceof Error ? cause.message : "unknown error");
      return this.#giveUp(job, "interrupted", "An internal error stopped the run");
    }).finally(() => { this.#jobs.delete(id); });
    return this.get(id);
  }
  /** Never throws, because the next run waits for it. The database may be what failed, so it is tried for a while. */
  async #giveUp(job: Job, status: "cancelled" | "interrupted", what: string): Promise<void> {
    for (let attempt = 0; attempt < (this.#open ? 20 : 3); attempt++) {
      try {
        for (const id of job.held) { this.context.spend.settle(id, { sent: true, costUsd: null }); job.held.delete(id); }
        if (this.#open) this.#settleCases(job.id, job.record, status, what);
        return;
      } catch { await Bun.sleep(500); }
    }
  }
  /** Answers once the open calls are settled, so that the cost it shows is final. */
  async cancel(idValue: unknown): Promise<PromptRunView> {
    const id = parseId(idValue), [row] = this.#rows("id=? AND record IS NOT NULL", id), job = this.#jobs.get(id);
    if (row && isActive(row.status)) {
      if (job) { job.stopped = true; job.abort.abort(); }
      try { this.#settleCases(id, job?.record ?? JSON.parse(row.record!) as PromptRunRecord, "cancelled", "You stopped the run"); } catch (cause) { if (!job) throw cause; }
      if (job) await Promise.race([Promise.allSettled(job.open), Bun.sleep(2000)]);
    }
    return this.get(id);
  }
  #live(job: Job): boolean { return this.#open && !job.abort.signal.aborted; }

  async #run(job: Job): Promise<void> {
    if (!this.#live(job)) return;
    this.#save(job.id, "running", job.record);
    const waiting = job.record.cases.flatMap((item, index) => item.status === "notStarted" ? [index] : []);
    const workers = await Promise.allSettled(Array.from({ length: P.concurrency }, async () => { try {
      for (let index = waiting.shift(); index !== undefined && this.#live(job); index = waiting.shift()) {
        const reservation = await this.#reserve(job, index);
        if (typeof reservation === "string") { Object.assign(job.record.cases[index], { status: "notSent", reason: reservation }); this.#save(job.id, "running", job.record); continue; }
        if (!reservation) return;
        const call = this.#send(job, index, reservation).finally(() => { job.open.delete(call); });
        job.open.add(call); await call;
      }
    } catch (cause) { job.abort.abort(); throw cause; } }));
    const failed = workers.find(worker => worker.status === "rejected");
    if (failed) throw failed.reason;
    if (this.#live(job)) await this.#grade(job);
  }
  /** Waits for open calls when a limit is full, because their real cost is usually far below what they hold. */
  async #reserve(job: Job, index: number): Promise<SpendReservation | string | null> {
    for (;;) {
      if (!this.#live(job)) return null;
      try {
        const reservation = this.context.spend.reserve({ purpose: "promptRun", operationId: job.id, target: job.request.target, promptBytes: Buffer.byteLength(job.plan.filled[index].text!),
          maxOutputTokens: job.request.options.maxOutputTokens, operationCapMicrousd: job.capMicrousd });
        job.held.add(reservation.id); return reservation;
      } catch (cause) {
        if (!(cause instanceof EvaluationError) || cause.status !== 409) throw cause;
        if (!job.open.size) return cause.message.startsWith("Cost limit") ? "The cost limit was reached before this call." : `The spending limit for ${PROVIDER_NAMES[job.request.target.provider]} was reached before this call.`;
        await Promise.race(job.open);
      }
    }
  }
  async #send(job: Job, index: number, reservation: SpendReservation): Promise<void> {
    const { plan: { prompt, dataset, filled }, request: { target, options }, record } = job, { host, spend } = this.context;
    const settle = (outcome: Parameters<SpendLedger["settle"]>[1]) => { spend.settle(reservation.id, outcome); job.held.delete(reservation.id); };
    const row = record.cases[index], text = filled[index].text!, startedAt = Date.now();
    row.status = "running"; this.#save(job.id, "running", record);
    let result: Awaited<ReturnType<typeof host.client.execute>>;
    try { result = await host.client.execute({ target, compiled: text, options, signal: job.abort.signal }); }
    catch (cause) {
      settle(cause instanceof ComparisonProviderError && !cause.billable ? { sent: false } : { sent: true, costUsd: null });
      if (this.#live(job)) { Object.assign(row, { status: "failed", reason: failure(cause, PROVIDER_NAMES[target.provider]) }); this.#save(job.id, "running", record); }
      return;
    }
    const { estimate } = estimateComparisonUsage(target, result.usage);
    settle({ sent: true, costUsd: estimate.coverage === "complete" ? estimate.totalUsd : null });
    if (!this.#live(job)) return;
    try {
      const { runId, body } = promptRunTrace({ promptRunId: job.id, promptId: prompt.id, promptName: prompt.name, revision: prompt.revision, caseInput: dataset.cases[index].input!, prompt: text, target, options, result, startedAt, endedAt: Date.now() });
      host.recordTrace(body); Object.assign(row, { status: "completed", runId });
    } catch { Object.assign(row, { status: "failed", reason: "The answer arrived but could not be saved." }); }
    this.#save(job.id, "running", record);
  }
  async #grade(job: Job): Promise<void> {
    const { record, plan: { prompt, dataset } } = job, instructions = sharedInstructions(prompt, job.request.variables);
    const context = PromptRuns.#context(instructions);
    const results: CaseResult[] = [], missing: Array<{ caseId: string; caseName: string; reason: "noRun" }> = [];
    for (const [index, { runId, caseId, caseName }] of record.cases.entries()) {
      try {
        if (!runId) throw new EvaluationError("No run", 404);
        // This run was made from the case, so its input is known even where a snapshot cannot tell plain JSON from a chat.
        results.push(pendingCase(dataset.cases[index], runId, { ...loadSnapshot(runId), input: dataset.cases[index].input, context }));
      } catch (cause) {
        if (!(cause instanceof EvaluationError)) throw cause;
        missing.push({ caseId, caseName, reason: "noRun" });
        if (runId) record.cases[index].reason = `This answer could not be graded. ${cause.message}`;
      }
    }
    let experimentId: string | null = null;
    if (!results.length) record.note = record.cases.some(item => item.runId) ? "The answers could not be graded, so there is no experiment." : "No case got an answer, so there is no experiment.";
    while (results.length && !experimentId && !record.note) {
      try { experimentId = this.context.evaluations.enqueue({ name: job.name, revision: dataset, results, missing, origin: { origin: "promptRun" }, ...(job.judgeConsent ? { judgeConsent: job.judgeConsent } : {}) }).experiment.id; }
      catch (cause) {
        if (!(cause instanceof EvaluationError)) throw cause;
        if (!cause.message.startsWith("Too many experiments")) { record.note = `The answers were saved as runs, but no experiment was made: ${cause.message}`; continue; }
        await Bun.sleep(500); if (!this.#live(job)) return;
      }
    }
    record.completedAt = Date.now(); this.#save(job.id, "completed", record, experimentId);
  }

  async stop(): Promise<void> { this.#open = false; for (const job of this.#jobs.values()) job.abort.abort(); await this.#tail; }
  resume(): void { this.#open = true; }
}
