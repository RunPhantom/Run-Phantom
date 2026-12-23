import { CONVERSATION_FORMAT, CONVERSATION_LIMITS, parseScenarioV2, PREVIOUS_REPLY } from "../../../../../src/evaluations/conversation-protocol";
import type { CapturedTurn } from "../../../../../src/evaluations/scenario";
import type { Rule } from "../../../../../src/evaluations/protocol";
import type { ScenarioV2 } from "../../../api/evaluations-e";
import { checkSentence as sentence, readCheck } from "../check-text";

export type ReplyMode = "none" | "contains" | "equals";
/**
 * `editing` holds a check that is still open in the form, so saving can finish it instead of losing it. `unfinished` means
 * that a field holds text that is not part of the check yet.
 */
export interface ChecksDraft { checks: Rule[]; editing: { index: number | null; draft: Rule; unfinished?: boolean } | null }
export interface TurnDraft extends ChecksDraft { id: string; user: string; mode: ReplyMode; reply: string }
export interface ConversationDraft { name: string; turns: TurnDraft[] }

export const NO_TOOLS: Rule = { kind: "budget", metric: "toolCalls", max: 0 };
export const NO_ERRORS: Rule = { kind: "errors", max: 0 };
export const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
export function checkSentence(rule: Rule): string {
  if (same(rule, NO_TOOLS)) return "No tool runs";
  if (same(rule, NO_ERRORS)) return "No step fails";
  if (rule.kind === "tools" && rule.operation === "exact") return `Runs exactly these tools, in this order: ${rule.names.join(", ")}`;
  if (rule.kind === "output") return `Reply ${rule.operation === "equals" ? "is exactly" : rule.operation === "contains" ? "contains" : "does not contain"} “${rule.value}”`;
  return sentence(rule);
}

export function newTurn(user = "", checks: Rule[] = []): TurnDraft {
  return { id: crypto.randomUUID(), user, mode: "none", reply: "", checks, editing: null };
}
export const emptyDraft = (): ConversationDraft => ({ name: "", turns: [newTurn("", [NO_ERRORS])] });

/** The first exact or contains check becomes the expected reply. Every other check stays in the list. */
export function draftOf({ name, turns }: ScenarioV2): ConversationDraft {
  return { name, turns: turns.map(({ user, rules }) => {
    const index = rules.findIndex(rule => rule.kind === "output" && rule.operation !== "notContains"), found = rules[index];
    const checks = rules.filter((_, position) => position !== index);
    return { ...newTurn(user, checks), ...(found?.kind === "output" ? { mode: found.operation as ReplyMode, reply: found.value } : {}) };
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

/** Tells a person what to correct. */
export class DraftProblem extends Error {}
export function finishChecks({ checks, editing }: ChecksDraft): Rule[] {
  if (!editing) return checks;
  if (editing.unfinished) throw new Error("Add the text you typed to the open check, or clear it.");
  const read = readCheck(editing.draft, editing.index === null ? undefined : checks[editing.index]);
  if (!read.ok) throw new Error(read.problem);
  const { rule } = read;
  if (rule.kind === "rubric") throw new Error("A model judge cannot check a conversation. Choose another kind of check.");
  return editing.index === null ? [...checks, rule] : checks.map((item, index) => index === editing.index ? rule : item);
}
/** The same draft with every open check finished. Turns keep their identity, so the field being typed in stays. */
export function settled(draft: ConversationDraft): ConversationDraft {
  return { ...draft, turns: draft.turns.map(turn => ({ ...turn, checks: finishChecks(turn), editing: null })) };
}
export function scenarioOf({ name, turns }: ConversationDraft): ScenarioV2 {
  if (!name.trim()) throw new DraftProblem("Give the conversation a name.");
  const built = turns.map((turn, index) => {
    const fail = (message: string): never => { throw new DraftProblem(`Turn ${index + 1}: ${message}`); };
    if (!turn.user.trim()) fail("write what the user says.");
    if (turn.user.split(PREVIOUS_REPLY).length > (index ? 2 : 1)) fail(index ? "use the previous reply only once." : "there is no previous reply yet.");
    if (turn.mode === "contains" && !turn.reply.trim()) fail("write the text that the reply should contain.");
    if (turn.mode === "equals" && !turn.reply) fail("write the exact reply, or choose Not checked.");
    let checks: Rule[];
    try { checks = finishChecks(turn); } catch (cause) { return fail(cause instanceof Error ? cause.message : "finish the open check."); }
    const rules: Rule[] = [...(turn.mode === "none" ? [] : [{ kind: "output" as const, operation: turn.mode, value: turn.reply }]), ...checks];
    if (rules.length > 8) fail(`use at most 8 checks. This turn has ${rules.length}.`);
    return { user: turn.user, rules };
  });
  try { return parseScenarioV2({ format: CONVERSATION_FORMAT, name, turns: built }); }
  catch (cause) { throw new DraftProblem(cause instanceof Error ? cause.message + (/[.!?]$/.test(cause.message) ? "" : ".") : "This conversation cannot be saved."); }
}
