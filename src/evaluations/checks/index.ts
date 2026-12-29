import type { CheckModule, CheckRegistry, NewCodeRule, Rule, Snapshot } from "../protocol";
import { callsCheck } from "./calls";
import { limitCheck } from "./limit";
import { pending } from "./pending";
import { reportedCheck } from "./reported";
import { shapeCheck } from "./shape";
import { toolInputCheck } from "./tool-input";
import { valueCheck } from "./value";

type NewKind = NewCodeRule["kind"];
/** Kinds that cannot be saved yet. Remove a kind here, and nowhere else, to make it available. */
export const PENDING_CHECKS: ReadonlySet<NewKind> = new Set<NewKind>();
const open = <R extends NewCodeRule>(check: CheckModule<R>): CheckModule<R> => PENDING_CHECKS.has(check.kind) ? pending(check) : check;

export const CHECKS: CheckRegistry = {
  calls: open(callsCheck), value: open(valueCheck), shape: open(shapeCheck), limit: open(limitCheck), toolInput: open(toolInputCheck), reported: open(reportedCheck),
};
export const isNewCodeKind = (kind: unknown): kind is NewKind => typeof kind === "string" && Object.hasOwn(CHECKS, kind);
export const isNewCodeRule = (rule: Rule): rule is NewCodeRule => isNewCodeKind(rule.kind);

type AnyCheck = CheckModule<NewCodeRule>;
/** The registry pairs every kind with the module for its own rule, which a lookup by a union of kinds cannot express. */
export const checkFor = (kind: NewKind): AnyCheck => CHECKS[kind] as unknown as AnyCheck;
export const availableChecks = (): AnyCheck[] => (Object.keys(CHECKS) as NewKind[]).filter(kind => !PENDING_CHECKS.has(kind)).map(checkFor);

const EXISTING_KINDS = ["output", "json", "jsonPath", "tools", "toolArgument", "toolCount", "budget", "errors", "rubric"] as const;
export const RULE_KINDS: ReadonlySet<string> = new Set<Rule["kind"]>([...EXISTING_KINDS, ...Object.keys(CHECKS) as NewKind[]]);

/** A verdict on these needs a complete list of tool steps, whatever kind of check asks. */
export function readsTools(rule: Rule): boolean {
  if (rule.kind === "tools" || rule.kind === "toolCount" || rule.kind === "toolArgument" || rule.kind === "calls" || rule.kind === "toolInput") return true;
  if (rule.kind === "budget") return rule.metric === "toolCalls";
  if (rule.kind === "limit") return rule.measure !== "modelCalls";
  return (rule.kind === "value" || rule.kind === "shape") && (rule.from.in === "toolArgument" || rule.from.in === "toolResult");
}
/** A judge that reads tool steps can never decide a prompt run, so it is not asked. */
export const isStepJudge = (rule: Rule): boolean => rule.kind === "rubric" && rule.evidence?.toolPath === true;
/** For places that check an answer without asking any model. */
export const judgeNotRun = (rule: Rule): string => isStepJudge(rule) ? "A model judge is not run here. This one reads tool steps, and a prompt has none." : "A model judge is not run here. Run the prompt on a dataset to use it.";
/** Why this snapshot can never answer the rule, or null. */
export function evidenceGap(rule: Rule, snapshot: Snapshot): string | null {
  if (snapshot.origin !== "promptRun") return null;
  if (rule.kind === "reported") return "A prompt run never ran your code, so it has no reported checks";
  if (readsTools(rule)) return "A prompt run never ran your agent, so it has no tool steps to check";
  // An answer that was cut may be short and quick only because it was cut.
  return snapshot.output.complete ? null : "The answer is not complete, so nothing about it can be decided";
}
