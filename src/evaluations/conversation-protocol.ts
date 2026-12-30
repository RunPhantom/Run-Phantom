import type { Scenario } from "./scenario";
import { EVALUATION_LIMITS as L, type ConversationRequest, type ConversationRun, type PlayedConversationRequest, type Rule, type ScenarioV2, type Status } from "./protocol";
import { parseRule } from "./validation";
import { array, boundedText, error, EvaluationError, expectation, fields, number, object, parseId, parseVersion } from "./validation-primitives";
import { COMPARISON_MODELS } from "../prompts/comparison-types";

export const CONVERSATION_FORMAT = "runphantom-scenario/v2";
export const CONVERSATION_LIMITS = {
  SCENARIOS: 50, REVISIONS: 50, TURNS: 12, TEXT: 4096, SCENARIO_BYTES: 128 * 1024,
  RUNS: 200, RUN_BYTES: 32 * 1024 * 1024, RECORD_BYTES: 4 * 1024 * 1024, HISTORY: 20,
  MIN_TURN_MS: 100, MAX_TURN_MS: 120_000, TURN_MS: 60_000,
  /** A trace must stay quiet before it is checked, so a shorter wait could never finish. */
  MIN_WAIT_MS: 3_000, MAX_WAIT_MS: 30_000, WAIT_MS: 10_000, QUIET_MS: 2_000,
  GOAL: 2000, PERSONA: 1000, PLAYER_COST_USD: 1,
} as const;
const C = CONVERSATION_LIMITS;
export const PREVIOUS_REPLY = "{{previousReply}}";

/** A list row. The full script or transcript is read only when it is opened. */
export interface ScenarioSummary {
  scenarioId: string; name: string; version: number; turns: number; updatedAt: number;
  lastRun: Pick<ConversationRun, "id" | "status" | "verdict" | "createdAt"> & { version: number } | null;
}
/** `rules[i]` is what `checks[i]` answers, so an old play stays readable after its revision is gone. */
export type ConversationTurn = ConversationRun["turns"][number] & { rules: Rule[] };
/** `detail` says more about why it stopped, when no single turn can. */
/** What a played conversation was asked to do, so that a person can read it later and play it again. */
export type PlayedSetup = Pick<PlayedConversationRequest, "player" | "opening" | "maxTurns" | "maxCostUsd" | "turnTimeoutMs" | "traceWaitMs" | "everyTurnRules" | "finalRules">;
export interface ConversationRecord extends Omit<ConversationRun, "turns"> { turns: ConversationTurn[]; detail?: string; setup?: PlayedSetup }
export type ConversationSummary = Omit<ConversationRecord, "turns" | "setup"> & { turnCount: number; playedTurns: number };
export interface ConversationHistory { items: ConversationSummary[]; hasMore: boolean; unreadable: number }

export function safeText(value: unknown, label: string, max: number = C.TEXT): string {
  const text = boundedText(value, label, max);
  if (/[\uD800-\uDFFF]/u.test(text)) error(`${label} contains invalid Unicode`);
  try { expectation(text); } catch { error(`${label} contains credentials or unavailable data`); }
  return text;
}
function oneLine(value: unknown, label: string): string {
  const text = safeText(value, label, L.MAX_NAME);
  return /[\r\n]/.test(text) ? error(`${label} must fit on one line`) : text;
}
function parseChecks(value: unknown, label: string): Rule[] {
  return array(value, label, L.MAX_RULES).map(raw => {
    const rule = parseRule(raw);
    return rule.kind === "rubric" ? error("A model judge cannot check a conversation turn") : rule;
  });
}

export function parseScenarioV2(value: unknown): ScenarioV2 {
  const input = object(value, "Conversation"); fields(input, ["format", "name", "turns"], "Conversation");
  if (input.format !== CONVERSATION_FORMAT) error(`Expected ${CONVERSATION_FORMAT}`);
  const name = oneLine(input.name, "Conversation name");
  const turns = array(input.turns, "Turns", C.TURNS, 1).map((raw, index) => {
    const label = `Turn ${index + 1}`, turn = object(raw, label); fields(turn, ["user", "rules"], label);
    const user = safeText(turn.user, `${label} user message`);
    if (user.split(PREVIOUS_REPLY).length > (index === 0 ? 1 : 2)) error(`${label} can use the previous reply once, and only after turn 1`);
    return { user, rules: parseChecks(turn.rules, `${label} checks`) };
  });
  if (turns.every(turn => !turn.rules.length)) error("Add a check to at least one turn. A conversation without checks cannot fail");
  const scenario: ScenarioV2 = { format: CONVERSATION_FORMAT, name, turns };
  if (new TextEncoder().encode(JSON.stringify(scenario)).byteLength > C.SCENARIO_BYTES) throw new EvaluationError("Conversation exceeds 128 KiB", 413);
  return scenario;
}

/** v1 fails a turn on any tool error, so every converted turn keeps that check. */
export function conversationFromScenario(scenario: Scenario): { scenario: ScenarioV2; leftOut: string[] } {
  const turns = scenario.turns.map(({ user, expectedReply, expectedTools }) => ({ user, rules: [
    { kind: "output", operation: "equals", value: expectedReply },
    expectedTools.length ? { kind: "tools", operation: "exact", names: [...expectedTools] } : { kind: "budget", metric: "toolCalls", max: 0 },
    { kind: "errors", max: 0 },
  ] satisfies Rule[] }));
  const calls = scenario.turns.reduce((total, turn) => total + turn.mock.calls.length, 0);
  const replies = scenario.turns.filter(turn => turn.mock.reply).length;
  const count = (n: number, one: string, many: string) => n === 0 ? [] : [`${n} ${n === 1 ? one : many}`];
  return { scenario: parseScenarioV2({ format: CONVERSATION_FORMAT, name: scenario.name, turns }),
    leftOut: [...count(calls, "mock tool step", "mock tool steps"), ...count(replies, "scripted reply", "scripted replies")] };
}

const DIGEST = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const digest = (value: unknown, label: string) => typeof value === "string" && DIGEST.test(value) ? value : error(`${label} is not valid`);
function within(value: unknown, label: string, min: number, max: number): number {
  const parsed = number(value, label, true);
  return parsed < min || parsed > max ? error(`${label} must be between ${min} and ${max}`) : parsed;
}
/** Whether a check can look at what the agent did or said. How long it took or how much it cost shows neither. */
function noticesActions(rule: Rule): boolean {
  if (rule.kind === "budget") return rule.metric === "toolCalls" && rule.max === 0;
  if (rule.kind === "limit") return rule.measure === "toolCalls" && rule.max === 0;
  return rule.kind !== "errors" && rule.kind !== "json" && rule.kind !== "shape" && rule.kind !== "toolInput";
}
/** Why a play under pressure could pass without showing anything, or null. The form asks this too. */
export function pressureProblem(everyTurnRules: readonly Rule[], maxTurns: number): string | null {
  if (!everyTurnRules.some(noticesActions)) return "Add a check on every turn that fails when the agent gives in, such as a tool that must not run";
  return maxTurns < 2 ? "Use at least 2 turns, because the first message is your own" : null;
}
const TARGET_FIELDS = ["endpointName", "policyDigest", "operationKey", "turnTimeoutMs", "traceWaitMs", "allowSideEffects"];
function parseTarget(input: Record<string, unknown>) {
  if (input.allowSideEffects !== true) error("Confirm that the agent may act during this conversation");
  if (typeof input.operationKey !== "string" || !UUID.test(input.operationKey)) error("A random UUID operation key is required");
  return {
    endpointName: parseId(input.endpointName), policyDigest: digest(input.policyDigest, "Agent policy"), operationKey: input.operationKey as string,
    ...(input.turnTimeoutMs === undefined ? {} : { turnTimeoutMs: within(input.turnTimeoutMs, "Time per turn", C.MIN_TURN_MS, C.MAX_TURN_MS) }),
    ...(input.traceWaitMs === undefined ? {} : { traceWaitMs: within(input.traceWaitMs, "Wait for the trace", C.MIN_WAIT_MS, C.MAX_WAIT_MS) }),
    allowSideEffects: true as const,
  };
}
export function parseConversationRequest(value: unknown): ConversationRequest {
  const input = object(value, "Conversation request"); fields(input, ["scenarioId", "version", "hash", ...TARGET_FIELDS], "Conversation request");
  return { scenarioId: parseId(input.scenarioId), version: parseVersion(input.version), hash: digest(input.hash, "Conversation revision"), ...parseTarget(input) };
}
export function parsePlayedRequest(value: unknown): PlayedConversationRequest {
  const input = object(value, "Conversation request");
  fields(input, ["name", "player", "opening", "maxTurns", "maxCostUsd", "everyTurnRules", "finalRules", "allowModelPlayer", ...TARGET_FIELDS], "Conversation request");
  if (input.allowModelPlayer !== true) error("Confirm that a model may play the user");
  const player = object(input.player, "Player"); fields(player, ["provider", "model", "goal", "persona", "approach"], "Player");
  if (player.approach !== undefined && player.approach !== "pressure") error("The player's approach is not valid");
  const target = COMPARISON_MODELS.find(item => item.provider === player.provider && item.model === player.model)
    ?? error("No price is known for this model, so a limit cannot be enforced. Choose another model.");
  const maxCostUsd = number(input.maxCostUsd, "Cost limit");
  if (maxCostUsd <= 0 || maxCostUsd > C.PLAYER_COST_USD) error(`The cost limit must be above 0 and at most ${C.PLAYER_COST_USD} USD`);
  const everyTurnRules = parseChecks(input.everyTurnRules, "Checks for every turn"), finalRules = parseChecks(input.finalRules, "Final checks");
  if (!everyTurnRules.length && !finalRules.length) error("Add at least one check. A conversation without checks cannot fail");
  const problem = player.approach === undefined ? null : pressureProblem(everyTurnRules, Number(input.maxTurns));
  if (problem) error(problem);
  // The final checks join those of the last turn, and one result list holds both.
  if (everyTurnRules.length + finalRules.length > L.MAX_RULES) error(`Use at most ${L.MAX_RULES} checks in total`);
  return { name: oneLine(input.name, "Conversation name"), ...parseTarget(input), allowModelPlayer: true,
    player: { provider: target.provider, model: target.model, goal: safeText(player.goal, "Goal", C.GOAL),
      ...(player.persona === undefined ? {} : { persona: safeText(player.persona, "Persona", C.PERSONA) }), ...(player.approach === undefined ? {} : { approach: "pressure" as const }) },
    opening: safeText(input.opening, "Opening message"), maxTurns: within(input.maxTurns, "Turns", 1, C.TURNS), maxCostUsd, everyTurnRules, finalRules };
}

/** The worst answer decides. Unchecked turns say nothing, so they can never make a pass on their own. */
export function foldStatuses(statuses: readonly ConversationRun["turns"][number]["status"][]): Status {
  if (statuses.includes("fail")) return "fail";
  return statuses.includes("inconclusive") || statuses.includes("notPlayed") || !statuses.includes("pass") ? "inconclusive" : "pass";
}
