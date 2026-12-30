import { createHash } from "node:crypto";
import type { CallCounter } from "../judge-consent";
import { UNAVAILABLE_EVIDENCE, type JudgeConsent, type JudgeUsage, type RubricRule, type RuleResult, type Snapshot } from "../protocol";
import { isToolName } from "../validation-primitives";
import { requirementCheck } from "./checks";
import { namedSteps, type ReviewEvidence } from "./evidence";
import { mask } from "./private";
import { quote } from "./facts";
import { MOST_EXACT_FIRST, REVIEW_QUESTIONS, reviewRule, type ReviewQuestion } from "./questions";
import { RUN_REVIEW_LIMITS as L, type AiReview, type ReviewFinding } from "./types";

export type Sees = AiReview["sawTools"];
/** A run as the judge reads it. Calls that only appear in messages are steps here too, and long results are kept whole. */
export interface JudgeView { snapshot: Snapshot; tools: Array<{ name: string; description: string | null }> }
export interface PreparedRun { view: JudgeView; stepsOf: (id: string | undefined) => ReviewFinding["steps"]; readable: Sees; /** Changes whenever anything changes that would be sent. */ fingerprint: string; /** Why this run cannot be sent, whatever the judge says. */ refused: string | null }

/** What the judge extension provides. Reviews own the questions and the screen. The judge owns the request, the price and the limits. */
export interface ReviewJudge {
  /** Why no review can start at all, such as a missing key. */
  unavailable(): string | null;
  plan(rule: RubricRule, view: JudgeView): { gap: string } | { gap: null; ceilingUsd: number | null; seesInstructions: boolean; /** The request in words, exactly as the model gets it. */ text: string };
  /** One counter for the calls and one for the cost cover everything that shares an operation. */
  open(operationId: string, consent: JudgeConsent, calls?: CallCounter): (rule: RubricRule, view: JudgeView, signal: AbortSignal) => Promise<RuleResult>;
  spent(operationId: string): { costUsd: number; unknownCostCalls: number; calls: number };
}

const MAX_VALUE_BYTES = 16 * 1024, MAX_ALL_BYTES = 160 * 1024;
/** JavaScript rounds larger whole numbers, and a judge would take the rounded one for a mistake of the agent. */
const rounded = (value: unknown): boolean => typeof value === "number" ? Number.isInteger(value) && !Number.isSafeInteger(value) : !!value && typeof value === "object" && Object.values(value).some(rounded);
type Value = { ok: true; value: unknown; bytes: number } | { ok: false };
/** One private field must not cost the judge the whole step, so only the field is left out, and the judge can see that it was. */
function sendable(value: unknown): Value {
  if (rounded(value)) return { ok: false };
  const text = JSON.stringify(value) as string | undefined;
  if (text === undefined || Buffer.byteLength(text) > MAX_VALUE_BYTES || UNAVAILABLE_EVIDENCE.test(text.replaceAll(/\[REDACTED\]|__REDACTED__/gi, ""))) return { ok: false };
  const safe = mask(value);
  return { ok: true, value: safe, bytes: Buffer.byteLength(JSON.stringify(safe)) };
}

/** Only what is sent counts. A new name for the run makes no answer an old one. */
function fingerprint(readable: Sees, { tools, snapshot }: JudgeView): string {
  const steps = snapshot.tools.map(({ name, error, arguments: args, result }) => [name, error, args?.value ?? null, result?.value ?? null]);
  return createHash("sha256").update(JSON.stringify([readable, tools, steps, snapshot.input, snapshot.output.value, "context" in snapshot ? snapshot.context : null, ...(snapshot.earlierText?.items.length ? [snapshot.earlierText.items.map(({ text }) => text)] : [])])).digest("hex").slice(0, 32);
}
function refusal({ status, snapshot, author }: ReviewEvidence): string | null {
  if (status.status === "live" || status.status === "quiet") return "This run is still working.";
  if (snapshot.output.value === null) return author?.exchange.output.some(part => part.type === "text") ? "The reply is too long or holds a private value, so it cannot be sent whole." : "This run has no reply that a model could read.";
  return snapshot.input === null ? "The request of the user is missing, too long or holds a private value." : null;
}

export function prepareRun(evidence: ReviewEvidence): PreparedRun {
  const calls = evidence.calls.filter(call => !call.prior), spans = new Map<string, string>();
  let bytes = 0, path = !evidence.pending.length && !evidence.unreadable.calls && !evidence.unreadable.modelCalls && calls.every(call => isToolName(call.name)), results = true, clock = 0;
  const tools = calls.map((call, index): Snapshot["tools"][number] => {
    const id = `call-${index + 1}`, args = sendable(call.args ?? {}), result = sendable(call.result);
    spans.set(id, call.spanId);
    path &&= call.argsKnown && args.ok;
    results &&= call.resultKnown && result.ok;
    bytes += (args.ok ? args.bytes : 0) + (result.ok ? result.bytes : 0);
    // Calls that came from one message share a time, and their order is known all the same.
    const startedAt = clock = Math.max(clock + .001, call.startedAt ?? 0);
    return { spanId: id, name: call.name, startedAt, endedAt: Math.max(startedAt, call.endedAt ?? 0), error: call.failure !== null,
      arguments: args.ok && call.argsKnown ? { status: "available", source: "inputPayload", value: args.value } : { status: "missing", source: null, value: null },
      result: result.ok && call.resultKnown ? { status: "available", source: "outputPayload", format: typeof result.value === "string" ? "text" : "json", value: result.value } : { status: "missing", source: null, format: null, value: null } };
  });
  if (bytes > MAX_ALL_BYTES) results = false;
  const { snapshot } = evidence, definitions = new Map(evidence.modelCalls.flatMap(call => call.exchange.tools.map(tool => [tool.name, tool] as const)));
  const readable: Sees = !path ? "none" : results ? "results" : "path";
  const view: JudgeView = { tools: mask([...definitions.values()].map(({ name, description }) => ({ name, description }))), snapshot: { ...snapshot, input: mask(snapshot.input), output: { ...snapshot.output, value: mask(snapshot.output.value) }, ...("context" in snapshot ? { context: mask(snapshot.context) } : {}), ...(snapshot.earlierText ? { earlierText: mask(snapshot.earlierText) } : {}), tools, toolsComplete: path, ...(path ? { toolInventory: "reconciled" as const } : {}), metrics: { ...snapshot.metrics, toolCalls: tools.length } } };
  return { view, readable, refused: refusal(evidence), fingerprint: fingerprint(readable, view), stepsOf: id => id === undefined ? [] : namedSteps(evidence, [spans.get(id) ?? id], L.steps) };
}

/** The second call is made only when the first answer reports a problem. */
export const CALLS_PER_RUN = 2;
export type RunPlan = { reason: string } | { reason: null; rule: RubricRule; sees: Sees; seesInstructions: boolean; ceilingUsd: number | null; text: string };
/** Sends as much evidence as can be read whole. A judge that sees part of a result could take the missing part for a fault. */
export function planRun(judge: ReviewJudge, { view, readable, refused }: PreparedRun): RunPlan {
  if (refused !== null) return { reason: refused };
  const order: Sees[] = ["results", "path", "none"];
  let reason = "";
  for (const sees of order.slice(order.indexOf(readable))) {
    const rule = reviewRule(sees), plan = judge.plan(rule, view);
    if (plan.gap === null) return { reason: null, rule, sees, seesInstructions: plan.seesInstructions, ceilingUsd: plan.ceilingUsd === null ? null : plan.ceilingUsd * CALLS_PER_RUN, text: plan.text };
    reason ||= plan.gap;
  }
  return { reason: /complete, readable/i.test(reason) ? "This run is too long to send whole, or part of it cannot be read." : reason };
}

const readable = (result: RuleResult) => { const ids = new Set(result.requirements?.map(answer => answer.id)); return REVIEW_QUESTIONS.every(({ id }) => ids.has(id)); };
export const reportsProblem = (result: RuleResult): boolean => readable(result) && !!result.requirements?.some(answer => answer.met === "no");
const sum = (a: number | null, b: number | null) => a === null || b === null ? null : a + b;
function bothUsages(a: JudgeUsage, b: JudgeUsage): JudgeUsage {
  return { ...a, inputTokens: sum(a.inputTokens, b.inputTokens), outputTokens: sum(a.outputTokens, b.outputTokens), cacheReadTokens: sum(a.cacheReadTokens, b.cacheReadTokens), cacheWriteTokens: sum(a.cacheWriteTokens, b.cacheWriteTokens),
    reasoningTokens: sum(a.reasoningTokens, b.reasoningTokens), costUsd: sum(a.costUsd, b.costUsd), costUnavailableReason: a.costUnavailableReason ?? b.costUnavailableReason };
}
/** A model that is asked twice often finds another fault the second time. Only what it reports both times counts. */
export function confirmed(first: RuleResult, second: RuleResult): { result: RuleResult; unconfirmed: boolean } {
  const usage = first.usage && second.usage ? bothUsages(first.usage, second.usage) : first.usage ?? second.usage;
  if (!readable(second)) return { result: { ...first, ...(usage ? { usage } : {}) }, unconfirmed: true };
  const again = new Map(second.requirements?.map(answer => [answer.id, answer.met]));
  return { unconfirmed: false, result: { ...first, ...(usage ? { usage } : {}), requirements: first.requirements?.map(answer => answer.met !== "no" || again.get(answer.id) === "no" ? answer : { id: answer.id, met: "unknown" as const, note: "The model saw a problem here at first, and none when it was asked again." }) } };
}

export function readAnswers(result: RuleResult, run: PreparedRun, plan: Extract<RunPlan, { reason: null }>, at: { runId: string; runUpdatedAt: number; fingerprint: string; reviewedAt: number }): AiReview | { reason: string } {
  const answers = new Map(result.requirements?.map(answer => [answer.id, answer]));
  if (!REVIEW_QUESTIONS.every(({ id }) => answers.has(id))) return { reason: result.reason || "The judge gave no usable answer." };
  const broken = new Map<string, Array<{ question: ReviewQuestion; reason: string | null }>>(), met: string[] = [], unknown: AiReview["unknown"] = [];
  for (const question of REVIEW_QUESTIONS) {
    const { id, met: fine, topic, needs } = question;
    const { met: answer, note, spanId } = answers.get(id)!, reason = quote(note ?? null);
    // An answer about evidence that was left out is a guess, whichever way it goes.
    const unseen = needs === "results" && plan.sees !== "results" || needs === "path" && plan.sees === "none";
    if (id === "follows-instructions" && !plan.seesInstructions) unknown.push({ question: topic, note: "The trace does not contain the agent's instructions." });
    else if (unseen) unknown.push({ question: topic, note: plan.sees === "none" ? "The tool steps of this run could not be sent." : "The tool results of this run could not be sent." });
    else if (answer === "yes") met.push(fine);
    else if (answer === "unknown") unknown.push({ question: topic, note: reason });
    else { const step = spanId ?? `no step for ${id}`; broken.set(step, [...broken.get(step) ?? [], { question, reason }]); }
  }
  // Answers that point at one step describe one mistake.
  const findings = [...broken].map(([step, answers]): ReviewFinding => {
    const [first, ...others] = answers.sort((a, b) => MOST_EXACT_FIRST.indexOf(a.question.id) - MOST_EXACT_FIRST.indexOf(b.question.id));
    const also = others.length ? ` This also counts against: ${others.map(({ question }) => question.topic.toLowerCase()).join(", ")}.` : "";
    return { id: `ai-${first.question.id}`, area: "instructions", level: "problem", title: first.question.broken, detail: `${first.reason ?? "The model gave no reason."}${also}`, said: null, found: null,
      steps: run.stepsOf(step.startsWith("no step") ? undefined : step), ...requirementCheck([first.question]) };
  });
  return { ...at, model: result.usage?.responseModel ?? plan.rule.model, sawInstructions: plan.seesInstructions, sawTools: plan.sees, findings, met, unknown, usage: result.usage ?? null };
}
