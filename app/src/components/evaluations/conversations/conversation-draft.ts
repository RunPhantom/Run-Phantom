import { CONVERSATION_FORMAT, CONVERSATION_LIMITS, parseScenarioV2, PREVIOUS_REPLY } from "../../../../../src/evaluations/conversation-protocol";
import type { CapturedTurn } from "../../../../../src/evaluations/scenario";
import type { Rule } from "../../../../../src/evaluations/protocol";
import type { ScenarioV2 } from "../../../api/evaluations-e";
import { readCheck } from "../check-text";

export type ReplyMode = "none" | "contains" | "equals";
/** `saved` is the check before any edit, so one that nobody touched stays exactly as it was. */
export interface CheckDraft { id: string; rule: Rule; saved?: Rule }
export interface ChecksDraft { checks: CheckDraft[]; editing: string | null }
export interface TurnDraft extends ChecksDraft { id: string; user: string; mode: ReplyMode; reply: string }
export interface ConversationDraft { name: string; turns: TurnDraft[] }

export const NO_TOOLS: Rule = { kind: "budget", metric: "toolCalls", max: 0 };
export const NO_ERRORS: Rule = { kind: "errors", max: 0 };
export const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
export const newCheck = (rule: Rule, saved = false): CheckDraft => ({ id: crypto.randomUUID(), rule, ...(saved ? { saved: rule } : {}) });

export function newTurn(user = "", rules: Rule[] = [], saved = false): TurnDraft {
  return { id: crypto.randomUUID(), user, mode: "none", reply: "", checks: rules.map(rule => newCheck(rule, saved)), editing: null };
}
export const emptyDraft = (): ConversationDraft => ({ name: "", turns: [newTurn("", [NO_ERRORS])] });

/** The first exact or contains check becomes the expected reply, unless it expects an empty one, which that field cannot say. Every other check stays in the list. */
export function draftOf({ name, turns }: ScenarioV2): ConversationDraft {
  return { name, turns: turns.map(({ user, rules }) => {
    const index = rules.findIndex(rule => rule.kind === "output" && rule.operation !== "notContains" && rule.value !== ""), found = rules[index];
    const checks = rules.filter((_, position) => position !== index);
    return { ...newTurn(user, checks, true), ...(found?.kind === "output" ? { mode: found.operation as ReplyMode, reply: found.value } : {}) };
  }) };
}
export function draftFromCaptures(captures: readonly CapturedTurn[]): ConversationDraft {
  const turns = captures.map(({ input }, index) => {
    if (!input?.trim() || input.length > CONVERSATION_LIMITS.TEXT) throw new Error(`Turn ${index + 1} of that conversation has no user message that can be used.`);
    return newTurn(input, [NO_ERRORS]);
  });
  if (!turns.length) throw new Error("That conversation has no turns.");
  return { name: "", turns };
}

/** Tells a person what to correct, and in which check. */
export class DraftProblem extends Error { constructor(message: string, readonly check?: string, readonly turn?: string) { super(message); } }
/** Throws for the first check that is not complete. */
export function finishChecks({ checks }: ChecksDraft): Rule[] {
  return checks.map(({ id, rule, saved }) => {
    const read = readCheck(rule, saved);
    if (!read.ok) throw new DraftProblem(read.problem, id);
    return read.rule;
  });
}
/** The draft as it was saved. Turns and checks keep their identity, so the field being typed in stays. */
export function settled(draft: ConversationDraft): ConversationDraft {
  return { ...draft, turns: draft.turns.map(turn => ({ ...turn, reply: turn.mode === "none" ? "" : turn.reply, checks: finishChecks(turn).map((rule, index) => ({ id: turn.checks[index].id, rule, saved: rule })) })) };
}
export function scenarioOf({ name, turns }: ConversationDraft): ScenarioV2 {
  if (!name.trim()) throw new DraftProblem("Give the conversation a name.");
  const built = turns.map((turn, index) => {
    const fail = (message: string): never => { throw new DraftProblem(`Turn ${index + 1}: ${message}`); };
    if (!turn.user.trim()) fail("write what the user says.");
    if (turn.user.length > CONVERSATION_LIMITS.TEXT) fail("shorten what the user says.");
    if (turn.mode !== "none" && turn.reply.length > CONVERSATION_LIMITS.TEXT) fail("shorten the expected reply.");
    if (turn.user.split(PREVIOUS_REPLY).length > (index ? 2 : 1)) fail(index ? "use the previous reply only once." : "there is no previous reply yet.");
    if (turn.mode === "contains" && !turn.reply.trim()) fail("write the text that the reply should contain.");
    if (turn.mode === "equals" && !turn.reply) fail("write the exact reply, or choose Not checked.");
    let checks: Rule[];
    try { checks = finishChecks(turn); } catch (cause) {
      if (cause instanceof DraftProblem) throw new DraftProblem(`Turn ${index + 1}: ${cause.message}`, cause.check, turn.id);
      throw cause;
    }
    const rules: Rule[] = [...(turn.mode === "none" ? [] : [{ kind: "output" as const, operation: turn.mode, value: turn.reply }]), ...checks];
    if (rules.length > 8) fail(`use at most 8 checks. This turn has ${rules.length}.`);
    return { user: turn.user, rules };
  });
  try { return parseScenarioV2({ format: CONVERSATION_FORMAT, name, turns: built }); }
  catch (cause) { throw new DraftProblem(cause instanceof Error ? cause.message + (/[.!?]$/.test(cause.message) ? "" : ".") : "This conversation cannot be saved."); }
}
