import { isThinkingBlock } from "../prompts/comparison-types";
import { getEffectiveSecret } from "../secret-store";
import { getProviderBaseURL, getProviderHeaders } from "../provider-options";
import { redactText, sanitizeWithReport } from "../verification/serialization";
import { earlierMessages, judgedRequirements, judgeEvidence, credentialGap, NO_SYSTEM_PROMPT, requirementsRequest, scoreRequest, wireId, type JudgeEvidence, type JudgeRequest } from "./judge-request";
import { EVIDENCE_RUBRIC_EVALUATOR_VERSION, evaluatorVersion } from "./evaluator-versions";
import { callLocalJudge, NOTHING_ANSWERS, readLocalJudge } from "./judge-local";
import { emptyReplyGap } from "./empty-reply";
import { NOTHING_BROKEN } from "./ending-words";
import { createHash } from "node:crypto";
import { EvaluationError } from "./validation-primitives";
import { normalizeEvaluationInput, EVALUATION_LIMITS as L, UNAVAILABLE_EVIDENCE, type DatasetCase, type RubricRule, type Rule, type RuleResult, type Snapshot } from "./protocol";
import { boundRuleResult, RUBRIC_EVALUATOR_VERSION } from "./rules";
import { strictEvidenceJson } from "./evidence-reader/json";
import { readerLimits } from "./evidence-reader/limits";
import { measureJudgeUsage, unavailableJudgeUsage } from "./judge-usage";
import type { JudgeUsage } from "./protocol";

type Provider = JudgeUsage["provider"];
export interface JudgeCall { provider: RubricRule["provider"]; model: string; promptBytes: number; maxOutputTokens: number }
export type SettleCall = (outcome: { sent: false } | { sent: true; costUsd: number | null }) => void;
export interface JudgeOptions {
  signal?: AbortSignal; fetch?: typeof globalThis.fetch;
  expectedAnswer?: string;
  /** Every private value was already replaced by a note, so the rest can be sent. */
  isMasked?: true;
  /** Called just before a request leaves. Throws to stop it, or returns what to call with its outcome. */
  admit?: (call: JudgeCall) => SettleCall;
  /** Called after that, still before the request leaves, so that a stopped daemon knows about it. Throws to stop the request. */
  onSend?: (usage?: JudgeUsage) => void;
}
export const NO_KEY = "Model judge provider key is not configured";
/** A reasoning model reads the whole tool path before it answers. */
const REQUIREMENTS_TIMEOUT_MS = 90_000, LOCAL_TIMEOUT_MS = 180_000;

const encoder = new TextEncoder();
const responseLimits = readerLimits({ maxDepth: 12 });
export class JudgeFailure extends Error {}
/** Says where a judge failed that did not say it itself. Nothing it sent is repeated. */
const unexplained = (answered: boolean) => answered ? "The model judge's answer was cut off or was not plain JSON, without other text around it" : "The connection to the model judge failed before its answer was complete";

type HostedRule = RubricRule & { provider: JudgeUsage["provider"] };
function validRule(rule: RubricRule): rule is HostedRule {
  if (!rule || typeof rule !== "object" || Array.isArray(rule)) return false;
  if (Object.keys(rule).some((key) => !["kind", "provider", "model", "rubric", "threshold"].includes(key))) return false;
  return rule.kind === "rubric" && (rule.provider === "openai" || rule.provider === "anthropic")
    && typeof rule.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(rule.model)
    && typeof rule.rubric === "string" && rule.rubric.trim().length > 0 && rule.rubric.length <= L.MAX_RUBRIC
    && typeof rule.threshold === "number" && Number.isFinite(rule.threshold) && rule.threshold >= 0 && rule.threshold <= 1;
}

function readable(text: unknown): text is string {
  return typeof text === "string" && encoder.encode(text).byteLength <= L.MAX_TEXT_BYTES
    && !UNAVAILABLE_EVIDENCE.test(text) && redactText(text) === text;
}

/** Read the decompressed response incrementally; neither .json() nor .text() provides a size bound. */
async function readResponse(response: Response, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) {
    void response.body?.cancel().catch(() => undefined);
    throw new JudgeFailure("Model judge was cancelled");
  }
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null && Number(declaredLength) > L.MAX_JUDGE_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    throw new JudgeFailure("Model judge response exceeded the size limit");
  }
  if (!response.body) throw new JudgeFailure("Model judge returned an empty response");
  const reader = response.body.getReader();
  const cancel = (): void => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const part = await reader.read();
      if (signal.aborted) throw new JudgeFailure("Model judge was cancelled");
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > L.MAX_JUDGE_RESPONSE_BYTES) throw new JudgeFailure("Model judge response exceeded the size limit");
      text += decoder.decode(part.value, { stream: true });
    }
    text += decoder.decode();
    return strictEvidenceJson(text, responseLimits);
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new JudgeFailure("Model judge returned an invalid response");
  return value as Record<string, unknown>;
}

/** The one text block of a complete answer. A refusal, a tool call or an answer cut short is not a judgment. */
function judgmentText(provider: RubricRule["provider"], body: unknown): unknown {
  const envelope = object(body);
  if (envelope.error != null || envelope.type === "error") throw new JudgeFailure("Model judge returned an error");
  let content: unknown;
  if (provider !== "anthropic") {
    if (!Array.isArray(envelope.choices) || envelope.choices.length !== 1) throw new JudgeFailure("Model judge returned an invalid response");
    const choice = object(envelope.choices[0]);
    const message = object(choice.message);
    if (choice.finish_reason !== "stop" || message.role !== "assistant" || message.refusal != null
      || (message.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length > 0))
      || message.function_call != null) {
      throw new JudgeFailure("Model judge did not return a complete judgment");
    }
    content = message.content;
  } else {
    if (envelope.stop_reason !== "end_turn" || (envelope.role !== undefined && envelope.role !== "assistant")
      || !Array.isArray(envelope.content)) {
      throw new JudgeFailure("Model judge did not return a complete judgment");
    }
    const blocks = envelope.content.filter(block => !isThinkingBlock(block));
    if (blocks.length !== 1) throw new JudgeFailure("Model judge did not return a complete judgment");
    const block = object(blocks[0]);
    if (block.type !== "text") throw new JudgeFailure("Model judge returned an unsupported content block");
    content = block.text;
  }
  if (typeof content !== "string") throw new JudgeFailure("Model judge returned an invalid judgment");
  return strictEvidenceJson(content, responseLimits);
}
function parseScore(provider: Provider, body: unknown): { score: number; reason: string } {
  const result = object(judgmentText(provider, body));
  if (Object.keys(result).length !== 2 || !Object.hasOwn(result, "score") || !Object.hasOwn(result, "reason")
    || typeof result.score !== "number" || !Number.isFinite(result.score) || result.score < 0 || result.score > 1
    || typeof result.reason !== "string" || !result.reason.trim() || result.reason.length > L.MAX_REASON) {
    throw new JudgeFailure("Model judge returned an invalid judgment");
  }
  return { score: result.score, reason: result.reason };
}

/** Why a score cannot be asked for, or null. A reused score and an estimate must answer this as a real call does. */
export function scoreGap(snapshot: Snapshot, input: string | null): string | null {
  const unproven = snapshot?.complete && snapshot.output ? emptyReplyGap(snapshot.output) : null;
  if (unproven !== null) return unproven;
  if (!snapshot || snapshot.version !== 1 || !snapshot.complete || !snapshot.output?.complete
    || !readable(input) || !readable(snapshot.input) || !readable(snapshot.output.value)) return "Model judge requires complete, readable input and output evidence";
  return normalizeEvaluationInput(snapshot.input) === normalizeEvaluationInput(input) ? null : "Candidate input does not match the frozen case input";
}

/** Why this evidence can never reach a judge, or null. */
export const judgeGap = (rule: RubricRule, snapshot: Snapshot, input: string | null, expectedAnswer?: string | null): string | null =>
  evaluatorVersion(rule) === EVIDENCE_RUBRIC_EVALUATOR_VERSION ? judgeEvidence(rule, snapshot, input, expectedAnswer ?? undefined).gap : scoreGap(snapshot, input);
/** A judge that a prompt run can never ask. Nobody has to allow it or pay for it. */
export const isNeverAsked = (rule: Rule, snapshot: Snapshot, { input, expectedAnswer }: Pick<DatasetCase, "input" | "expectedAnswer">): boolean =>
  snapshot.origin === "promptRun" && rule.kind === "rubric" && judgeGap(rule, snapshot, input, expectedAnswer) !== null;

/** Fixed-provider, tool-free rubric adapter. Experiment admission owns explicit external-call opt-in. */
export async function evaluateRubric(
  rule: RubricRule,
  snapshot: Snapshot,
  frozenCaseInput: string | null,
  options: JudgeOptions = {},
): Promise<RuleResult> {
  if (rule && evaluatorVersion(rule) === EVIDENCE_RUBRIC_EVALUATOR_VERSION) return evaluateRequirements(rule, snapshot, frozenCaseInput, options);
  let expected: unknown = null, judgeKey: string | undefined;
  let key: string | null = null;
  const spanIds: string[] = [];
  let usage: JudgeUsage | undefined;
  const finish = (status: RuleResult["status"], reason: string, score: number | null = null): RuleResult => {
    // A malicious provider can echo even a key without a recognizable vendor prefix.
    const safeReason = key ? reason.split(key).join("[REDACTED]") : reason;
    const safeExpected = sanitizeWithReport(expected, { scrubString: (text) => key ? text.split(key).join("[REDACTED]") : text });
    const redactModel = usage?.responseModel && (!readable(usage.responseModel) || (key && usage.responseModel.includes(key)));
    if (redactModel && usage) {
      usage = { ...usage, responseModel: null, costUsd: null, rateRevision: null, costUnavailableReason: "Provider model was withheld" };
    }
    return boundRuleResult({ status, source: "llm", evaluatorVersion: RUBRIC_EVALUATOR_VERSION, score,
      reason: safeReason, actual: score === null ? null : { score }, expected: safeExpected.value, spanIds,
      redacted: safeReason !== reason || Boolean(safeExpected.redacted) || Boolean(redactModel), truncated: Boolean(safeExpected.truncation), ...(usage ? { usage } : {}), ...(judgeKey ? { judgeKey } : {}) });
  };
  try {
    if (options.signal?.aborted) return finish("inconclusive", "Model judge was cancelled");
    if (!validRule(rule)) return finish("inconclusive", "Model judge configuration is invalid");
    expected = { provider: rule.provider, model: rule.model, rubric: rule.rubric, threshold: rule.threshold };
    if (!readable(rule.rubric) || !readable(rule.model)) return finish("inconclusive", "Model judge configuration contains unavailable or sensitive text");
    const gap = scoreGap(snapshot, frozenCaseInput);
    if (gap !== null || frozenCaseInput === null || snapshot.output.value === null) return finish("inconclusive", gap ?? "Model judge requires complete, readable input and output evidence");
    if (snapshot.output.spanId) spanIds.push(snapshot.output.spanId);
    key = getEffectiveSecret(rule.provider);
    if (!key) return finish("inconclusive", NO_KEY);
    const candidateOutput = snapshot.output.value, earlier = earlierMessages(snapshot);
    const hidden = credentialGap({ frozenCaseInput, candidateOutput, earlier });
    if (hidden !== null) return finish("inconclusive", hidden);
    if ([rule.model, rule.rubric, frozenCaseInput, candidateOutput, ...earlier].some((text) => text.includes(key!))) {
      expected = { provider: rule.provider, model: rule.model, rubric: "[REDACTED]", threshold: rule.threshold };
      return finish("inconclusive", "Model judge input contains a provider credential");
    }
    const controller = new AbortController();
    let timedOut = false, answered = false, refused = false, settle: SettleCall | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = (): void => controller.abort();
    options.signal?.addEventListener("abort", cancel, { once: true });
    const abort = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener("abort", () => reject(new JudgeFailure(timedOut ? "Model judge timed out" : "Model judge was cancelled")), { once: true });
      timer = setTimeout(() => { timedOut = true; controller.abort(); }, L.JUDGE_TIMEOUT_MS);
    });
    try {
      if (options.signal?.aborted) controller.abort();
      if (controller.signal.aborted) await abort;
      const judge = async (): Promise<{ score: number; reason: string }> => {
        const request = scoreRequest(rule, frozenCaseInput, candidateOutput, earlier);
        // Results made without limits stay exactly as they were saved before keys existed.
        if (options.admit) judgeKey = judgeKeyOf(rule, request);
        settle = options.admit?.({ provider: rule.provider, model: rule.model, promptBytes: request.promptBytes, maxOutputTokens: request.maxOutputTokens });
        const waiting = unavailableJudgeUsage(rule.provider, rule.model, "Provider response was not received");
        options.onSend?.(waiting);
        usage = waiting;
        const response = await (options.fetch ?? globalThis.fetch)(getProviderBaseURL(rule.provider), {
          method: "POST", headers: getProviderHeaders(rule.provider, key!), body: JSON.stringify(request.body),
          redirect: "error", signal: controller.signal,
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          refused = NOT_BILLED.has(response.status);
          usage = unavailableJudgeUsage(rule.provider, rule.model, `Provider returned HTTP ${response.status}`);
          throw new JudgeFailure(`Model judge provider returned HTTP ${response.status}`);
        }
        answered = true;
        usage = unavailableJudgeUsage(rule.provider, rule.model, "Provider response was invalid or incomplete");
        const envelope = await readResponse(response, controller.signal);
        usage = measureJudgeUsage(rule.provider, rule.model, envelope);
        return parseScore(rule.provider, envelope);
      };
      const result = await Promise.race([judge(), abort]);
      if (controller.signal.aborted) return finish("inconclusive", timedOut ? "Model judge timed out" : "Model judge was cancelled");
      return finish(result.score >= rule.threshold ? "pass" : "fail", result.reason, result.score);
    } catch (error) {
      return finish("inconclusive", error instanceof JudgeFailure || error instanceof EvaluationError ? error.message : unexplained(answered));
    } finally {
      settle?.(usage && !refused ? { sent: true, costUsd: usage.costUsd } : { sent: false });
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
      controller.abort();
    }
  } catch {
    return finish("inconclusive", "Model judge could not access valid configuration or evidence");
  }
}

/** A wrong key, a missing right or a full quota is refused before a model runs, so nothing was used. */
const NOT_BILLED: ReadonlySet<number> = new Set([401, 403, 429]);

type Answer = NonNullable<RuleResult["requirements"]>[number];
const MAX_NAMED = 2, MAX_NAMED_TEXT = 90, MAX_NAMED_BYTES = 480;
/** The written requirements, as many as a saved reason can hold. */
export function named(label: string, texts: readonly string[]): string {
  if (!texts.length) return "";
  const shown = texts.slice(0, MAX_NAMED).map(text => text.replace(/\.$/, "")).map(text => `“${[...text].length > MAX_NAMED_TEXT ? `${[...text].slice(0, MAX_NAMED_TEXT - 1).join("")}…` : text}”`), more = texts.length - shown.length;
  return ` ${label}: ${shown.join(", ")}${more ? ` and ${more} more` : ""}.`;
}
const MAX_GAP = 240, INCOMPLETE = "Part of this run was not recorded.";
/** Names the requirements only. The judge's own words stay in the notes, which never reach a report. With a part of the run missing, only a failure stands. */
export function requirementsVerdict(answers: readonly Answer[], systemPrompt: boolean, requirements: ReadonlyArray<{ id: string; text: string }>, missing?: Extract<JudgeEvidence, { gap: null }>["missing"]): Pick<RuleResult, "status" | "score" | "reason"> {
  const written = new Map(requirements.map(item => [item.id, item.text])), texts = (met: Answer["met"]) => answers.filter(answer => answer.met === met).map(answer => written.get(answer.id) ?? answer.id);
  const broken = texts("no"), unknown = texts("unknown"), met = answers.length - broken.length - unknown.length;
  const status = broken.length ? "fail" : unknown.length ? "inconclusive" : "pass";
  const list = named("Not met", broken) + named("Cannot tell", unknown);
  const parts = [answers.length === 1 ? status === "pass" ? "Met." : status === "fail" ? "Not met." : "The judge could not tell."
    : `${met} of ${answers.length} requirements met.${Buffer.byteLength(list) <= MAX_NAMED_BYTES ? list : `${broken.length ? ` Not met: ${broken.length}.` : ""}${unknown.length ? ` Cannot tell: ${unknown.length}.` : ""}`}`];
  if (missing) {
    // A requirement that seems met can still be broken in the part that is missing, so nothing here counts it.
    const without = systemPrompt ? "" : ` ${NO_SYSTEM_PROMPT}`;
    if (status !== "fail") return { status: "inconclusive", score: null, reason: `${shorten(missing.reason, MAX_GAP)} ${INCOMPLETE} It cannot pass a check. ${NOTHING_BROKEN}` };
    const reason = `${answers.length === 1 ? "Not met." : named("Not met", broken).trim()}${without}`, noted = `${reason} ${INCOMPLETE}`;
    return { status, score: broken.length === answers.length ? 0 : null, reason: noted.length <= L.MAX_REASON ? noted : reason };
  }
  return { status, score: status === "inconclusive" ? null : met / answers.length, reason: [...parts, ...(systemPrompt ? [] : [NO_SYSTEM_PROMPT])].join(" ") };
}
/** The steps behind the verdict, or the graded response when no step was cited. */
export function decidingSpans(answers: readonly Answer[], responseSpan: string | null): string[] {
  const decided = answers.filter(answer => answer.met !== "yes"), spans = [...new Set((decided.length ? decided : answers).flatMap(answer => answer.spanId ?? []))].slice(0, 5);
  return spans.length ? spans : responseSpan ? [responseSpan] : [];
}

function parseAnswers(rule: RubricRule, body: unknown, spans: ReadonlyArray<string | null>): Answer[] {
  const invalid = (): never => { throw new JudgeFailure("Model judge returned an invalid judgment"); };
  const result = object(judgmentText(rule.provider, body)), requirements = judgedRequirements(rule);
  if (Object.keys(result).length !== 1 || !Array.isArray(result.requirements)) return invalid();
  const answers = new Map<string, Omit<Answer, "id">>();
  for (const raw of result.requirements) {
    const { id, note, step, met, ...rest } = object(raw);
    if (Object.keys(rest).length || typeof id !== "string" || typeof note !== "string" || typeof step !== "number" || met !== "yes" && met !== "no" && met !== "unknown" || answers.has(id)) return invalid();
    const spanId = Number.isInteger(step) ? spans[step - 1] : null;
    answers.set(id, { met, ...(note.trim() ? { note: note.trim() } : {}), ...(spanId ? { spanId } : {}) });
  }
  if (answers.size !== requirements.length) throw new JudgeFailure("Model judge did not answer every requirement");
  return requirements.map(({ id }, index) => ({ id, ...answers.get(wireId(index)) ?? invalid() }));
}

/** Identifies the question exactly: the provider and address, the model and its settings, the full prompt with its evidence, and the evaluator. */
export function judgeKeyOf(rule: RubricRule & { provider: Provider }, request: JudgeRequest): string {
  return createHash("sha256").update(JSON.stringify([evaluatorVersion(rule), rule.provider, getProviderBaseURL(rule.provider), request.body])).digest("hex");
}

/** Judges written requirements against the tool path. The model answers each one, and the verdict is decided here. */
async function evaluateRequirements(rule: RubricRule, snapshot: Snapshot, input: string | null, options: JudgeOptions): Promise<RuleResult> {
  let key: string | null = null, usage: JudgeUsage | undefined, judgeKey: string | undefined, sent = false;
  const scrub = (text: string) => key ? text.split(key).join("[REDACTED]") : text;
  const finish = (verdict: Pick<RuleResult, "status" | "score" | "reason">, requirements?: Answer[]): RuleResult => {
    if (usage?.responseModel && (!readable(usage.responseModel) || scrub(usage.responseModel) !== usage.responseModel)) {
      usage = { ...usage, responseModel: null, costUsd: null, rateRevision: null, costUnavailableReason: "Provider model was withheld" };
    }
    const reason = scrub(verdict.reason), spans = requirements ? decidingSpans(requirements, snapshot.output.spanId) : snapshot?.output?.spanId ? [snapshot.output.spanId] : [];
    let result: RuleResult;
    // Six full notes can pass the size of a stored result. Shorter notes are worth more than none.
    for (const length of [L.MAX_REQUIREMENT, 160, 110, 70, 30]) {
      const noted = requirements?.map(({ note, ...answer }) => note === undefined ? answer : { ...answer, note: shorten(scrub(note), length) });
      result = boundRuleResult({ ...verdict, reason, source: "llm", evaluatorVersion: EVIDENCE_RUBRIC_EVALUATOR_VERSION,
        actual: verdict.score === null ? null : { score: verdict.score }, expected: { provider: rule.provider, model: rule.model }, spanIds: spans,
        redacted: reason !== verdict.reason, truncated: false, ...(usage ? { usage } : {}), ...(sent ? { sent } : {}), ...(noted ? { requirements: noted } : {}), ...(judgeKey ? { judgeKey } : {}) });
      if (!result.truncated) break;
    }
    return result!;
  };
  const unknown = (reason: string) => finish({ status: "inconclusive", score: null, reason });
  let settle: SettleCall | undefined, timer: ReturnType<typeof setTimeout> | undefined, timedOut = false, answered = false, refused = false;
  const controller = new AbortController(), cancel = () => controller.abort();
  try {
    if (options.signal?.aborted) return unknown("Model judge was cancelled");
    const evidence = judgeEvidence(rule, snapshot, input, options.expectedAnswer);
    if (evidence.gap !== null) return unknown(evidence.gap);
    const hidden = options.isMasked ? null : credentialGap(evidence.record);
    if (hidden !== null) return unknown(hidden);
    const local = rule.provider === "local" ? readLocalJudge() : null;
    if (local && !local.config) return unknown(local.status.reason);
    if (local?.config && local.config.model !== rule.model) return unknown("The local judge file names a different model than this check");
    const request = requirementsRequest(rule, evidence, local?.config?.maximumOutputTokens);
    if (rule.provider !== "local") {
      key = getEffectiveSecret(rule.provider);
      if (!key) return unknown(NO_KEY);
      if ((request.system + request.userData).includes(key)) return unknown("Model judge input contains a provider credential");
      judgeKey = judgeKeyOf({ ...rule, provider: rule.provider }, request);
    }
    const limit = local ? LOCAL_TIMEOUT_MS : REQUIREMENTS_TIMEOUT_MS;
    const stopped = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener("abort", () => reject(new JudgeFailure(timedOut ? `Model judge timed out after ${limit / 1000} seconds` : "Model judge was cancelled")), { once: true });
    });
    // The race below may already be settled when the signal fires.
    stopped.catch(() => undefined);
    options.signal?.addEventListener("abort", cancel, { once: true });
    timer = setTimeout(() => { timedOut = true; controller.abort(); }, limit);
    const judge = async (): Promise<Answer[]> => {
      settle = options.admit?.({ provider: rule.provider, model: rule.model, promptBytes: request.promptBytes, maxOutputTokens: request.maxOutputTokens });
      const waiting = rule.provider === "local" ? undefined : unavailableJudgeUsage(rule.provider, rule.model, "Provider response was not received");
      options.onSend?.(waiting);
      sent = true; usage = waiting;
      if (local?.config) {
        const envelope = await callLocalJudge(local.config, request.body, controller.signal);
        answered = true;
        return parseAnswers(rule, envelope, evidence.spans);
      }
      const provider = rule.provider as Provider;
      const response = await (options.fetch ?? globalThis.fetch)(getProviderBaseURL(provider), {
        method: "POST", headers: getProviderHeaders(provider, key!), body: JSON.stringify(request.body), redirect: "error", signal: controller.signal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        refused = NOT_BILLED.has(response.status);
        usage = unavailableJudgeUsage(provider, rule.model, `Provider returned HTTP ${response.status}`);
        throw new JudgeFailure(`Model judge provider returned HTTP ${response.status}`);
      }
      answered = true;
      usage = unavailableJudgeUsage(provider, rule.model, "Provider response was invalid or incomplete");
      const envelope = await readResponse(response, controller.signal);
      usage = measureJudgeUsage(provider, rule.model, envelope);
      return parseAnswers(rule, envelope, evidence.spans);
    };
    const answers = await Promise.race([judge(), stopped]);
    return finish(requirementsVerdict(answers, evidence.systemPrompt, judgedRequirements(rule), evidence.missing), answers);
  } catch (error) {
    if (error instanceof EvaluationError && error.message === NOTHING_ANSWERS) sent = false;
    return unknown(error instanceof JudgeFailure || error instanceof EvaluationError ? error.message : sent ? unexplained(answered) : "Model judge could not access valid configuration or evidence");
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
    settle?.(sent && !refused ? { sent: true, costUsd: usage?.costUsd ?? null } : { sent: false });
    controller.abort();
  }
}
function shorten(text: string, length: number): string { return text.length <= length ? text : `${text.slice(0, length - 1).trimEnd()}…`; }
