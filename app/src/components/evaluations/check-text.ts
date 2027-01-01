import type { NewCodeRule, Rule, RuleResult, Snapshot, Status, ValueRule } from "../../../../src/evaluations/protocol";
import { checkFor, isNewCodeRule } from "../../../../src/evaluations/checks";
import { parseRule } from "../../../../src/evaluations/validation";
import { EVIDENCE_RUBRIC_EVALUATOR_VERSION, evaluatorVersion } from "../../../../src/evaluations/evaluator-versions";
import { buildRubric, rubricLabel } from "./rule-forms/rubric";

/** The words people see for a result. The stored values never change. */
export const STATUS_WORDS: Record<Status, string> = { pass: "Passed", fail: "Failed", inconclusive: "Could not check" };

const quote = (text: string) => `“${text.length > 80 ? `${text.slice(0, 77)}…` : text}”`;
export const shownValue = (value: unknown): string => typeof value === "string" ? quote(value) : shorten(JSON.stringify(value) ?? "nothing");
const shorten = (text: string) => text.length > 80 ? `${text.slice(0, 77)}…` : text;
const list = (names: readonly string[]) => names.length > 4 ? `${names.slice(0, 4).join(", ")} and ${names.length - 4} more` : new Intl.ListFormat("en").format(names);
const number = (value: number) => Number(value).toLocaleString("en-US", { maximumFractionDigits: 6 });

/** One check as a sentence a person could say. */
export function checkSentence(rule: Rule): string {
  if (isNewCodeRule(rule)) return newSentence(rule);
  switch (rule.kind) {
    case "output": return `Response ${{ equals: "is exactly", contains: "contains", notContains: "does not contain" }[rule.operation]} ${rule.value === "" ? "nothing" : quote(rule.value)}`;
    case "json": return "Response is valid JSON";
    case "jsonPath": return `Response ${rule.path ? `field ${rule.path}` : "JSON"} is ${shownValue(rule.equals)}`;
    case "tools": {
      const names = list(rule.names);
      return { required: `${names} ${rule.names.length > 1 ? "are" : "is"} called`, forbidden: `${names} ${rule.names.length > 1 ? "are" : "is"} never called`, allowed: `Only ${names} may be called`,
        sequence: `${rule.names.join(", then ")}, in this order`, exact: `Exactly these calls, in order: ${rule.names.join(", ")}`, unordered: `Exactly these calls, in any order: ${rule.names.join(", ")}` }[rule.operation];
    }
    case "toolCount": return `${rule.name} is called at most ${rule.max === 1 ? "once" : `${rule.max} times`}${rule.groupBy ? ` with the same ${rule.groupBy}` : ""}`;
    case "toolArgument": return `${rule.match === "all" ? "Every" : "At least one"} ${rule.name} call has ${rule.path || "the input"} ${shownValue(rule.equals)}`;
    case "budget": return { inputTokens: `At most ${number(rule.max)} input tokens`, outputTokens: `At most ${number(rule.max)} output tokens`, totalTokens: `At most ${number(rule.max)} tokens`,
      durationMs: `Takes at most ${number(rule.max)} ms`, costUsd: `Costs at most ${number(rule.max)} USD`, toolCalls: rule.max === 0 ? "No tool is called" : `At most ${number(rule.max)} tool ${rule.max === 1 ? "call" : "calls"}` }[rule.metric];
    case "errors": return rule.max === 0 ? "No step fails" : `At most ${number(rule.max)} ${rule.max === 1 ? "step fails" : "steps fail"}`;
    case "rubric": if (evaluatorVersion(rule) === EVIDENCE_RUBRIC_EVALUATOR_VERSION) return rubricLabel(rule);
      return `${rule.provider === "local" ? "Local model" : rule.provider === "openai" ? "OpenAI" : "Anthropic"} judge ${rule.model} scores at least ${rule.threshold}`;
  }
}
const repeated = (max: number | undefined) => max === 1 ? "twice" : `more than ${max} times`;
function newSentence(rule: NewCodeRule): string {
  if (rule.kind === "calls") {
    const names = rule.calls.map(call => `${call.name}${!call.succeeded ? "" : rule.calls.length > 1 ? " (must work)" : " without an error"}`), shown = names.length > 6 ? [...names.slice(0, 6), `${names.length - 6} more`] : names;
    if (rule.order === "same") return `Calls ${shown.length > 1 ? `${shown.slice(0, -1).join(", ")}, then ${shown.at(-1)}` : shown[0]}${rule.extra === "forbid" ? ", and nothing else" : ""}`;
    return `Calls ${rule.extra === "forbid" ? "exactly " : ""}${new Intl.ListFormat("en").format(shown)}${names.length > 1 ? ", in any order" : ""}`;
  }
  if (rule.kind === "limit" && rule.measure === "sameCalls") return `${rule.tool ? `${rule.tool} is not` : "No tool is"} called ${repeated(rule.max)} with the same input`;
  if (rule.kind === "limit") {
    const { measure, tool, min, max } = rule, bounds = max === undefined ? `at least ${number(min!)}` : min === undefined ? `at most ${number(max)}` : min === max ? `exactly ${number(max)}` : `between ${number(min)} and ${number(max)}`;
    const calls = (max ?? min) === 1 ? "call" : "calls", often = bounds === "exactly 1" ? "exactly once" : `${bounds} ${calls === "call" ? "time" : "times"}`;
    return { modelCalls: `Makes ${bounds} model ${calls}`, toolCalls: tool ? `${tool} is called ${often}` : `Makes ${bounds} tool ${calls}`,
      sameCalls: "", toolTimeTotalMs: `${tool ? `All ${tool} calls` : "All tool calls"} together take ${bounds} ms`, toolTimeSlowestMs: `The slowest ${tool ?? "tool"} call takes ${bounds} ms` }[measure];
  }
  if (rule.kind === "reported") return `Your own check ${rule.name} passes${rule.minScore === undefined ? "" : ` with a score of at least ${rule.minScore}`}`;
  if (rule.kind === "toolInput") return `Every ${rule.tool ? `call of ${rule.tool}` : "tool call"} fits what the tool declares`;
  return checkFor(rule.kind).label(rule);
}

const isShort = (value: unknown) => value !== null && value !== undefined && (typeof value !== "object" || JSON.stringify(value).length <= 80);
/** The reason, plus the recorded value when it helps. The value never reaches a report, so only the app says it. */
export function explainCheck(rule: Rule, { status, reason, actual, expected }: Pick<RuleResult, "status" | "reason" | "actual" | "expected">): string {
  if (status !== "fail") return reason;
  if (rule.kind === "reported" || rule.kind === "tools" || rule.kind === "toolCount" || rule.kind === "budget" || rule.kind === "errors" || rule.kind === "limit" || rule.kind === "toolInput" || rule.kind === "json" || rule.kind === "rubric") {
    const said = rule.kind === "reported" && actual && typeof actual === "object" && "reason" in actual ? actual.reason : null;
    return typeof said === "string" ? `${reason} It said ${quote(said)}.` : reason;
  }
  if (!isShort(actual) || Array.isArray(actual) && rule.kind === "calls" || actual === "[TRUNCATED]") return reason;
  const wanted = rule.kind === "value" || rule.kind === "shape" || !isShort(expected) || rule.kind === "output" ? "" : `, not ${shownValue(expected)}`;
  return `${reason} It was ${shownValue(actual)}${wanted}.`;
}

/** What must be true, never what went wrong. The name stays when the case is fixed, and then "refund fails" with a tick reads as a failure. */
export function caseNameFor(rule: Rule, failedTools: readonly string[] = []): string {
  if (rule.kind === "errors" && rule.max === 0 && failedTools.length) return `${list(failedTools)} ${failedTools.length === 1 ? "works" : "work"} without an error`;
  if (rule.kind === "tools" && rule.operation === "sequence" && rule.names.length === 2) return `${rule.names[0]} comes before ${rule.names[1]}`;
  if (rule.kind === "calls" && rule.calls.length === 1 && rule.calls[0].succeeded && !rule.calls[0].args && rule.extra === "allow") return `${rule.calls[0].name} works`;
  return checkSentence(rule);
}
/** The names of the tool steps that decided a result. A tool that the run called more than once also says which step it is. */
export function stepNames({ tools }: Pick<Snapshot, "tools">, spanIds: readonly string[]): Map<string, string> {
  return new Map(tools.flatMap(({ spanId, name }, index) => !spanIds.includes(spanId) || name === "Unavailable" ? []
    : [[spanId, tools.filter(tool => tool.name === name).length > 1 ? `${name} (step ${index + 1})` : name]]));
}

/** Older kinds and the value check ask the same questions, so one form edits them all. */
export function expandRule(rule: Rule): Rule {
  if (rule.kind === "output") return { kind: "value", from: { in: "response" }, test: rule.operation === "equals" ? { is: "equals", value: rule.value } : { is: rule.operation, text: rule.value } };
  if (rule.kind === "jsonPath") return { kind: "value", from: { in: "responseJson", path: rule.path }, test: { is: "equals", value: rule.equals } };
  if (rule.kind === "toolArgument") return { kind: "value", from: { in: "toolArgument", tool: rule.name, path: rule.path, calls: rule.match === "all" ? "every" : "any" }, test: { is: "equals", value: rule.equals } };
  if (rule.kind === "budget" && rule.metric === "toolCalls") return { kind: "limit", measure: "toolCalls", max: rule.max };
  return rule;
}
/** Saves the older kind whenever it can say the same thing, so cases saved before and after stay comparable. */
export function simplifyRule(rule: Rule): Rule {
  if (rule.kind === "limit" && rule.measure === "toolCalls" && rule.tool === undefined && rule.min === undefined && rule.max !== undefined) return { kind: "budget", metric: "toolCalls", max: rule.max };
  if (rule.kind !== "value") return rule;
  const { from, test } = rule;
  if (from.in === "response") {
    if (test.is === "equals" && typeof test.value === "string") return { kind: "output", operation: "equals", value: test.value };
    if ((test.is === "contains" || test.is === "notContains") && !test.ignoreCase && !test.wholeWords && !test.ignoreTypography) return { kind: "output", operation: test.is, value: test.text };
  }
  if (test.is !== "equals") return rule;
  if (from.in === "responseJson" && !from.inText) return { kind: "jsonPath", path: from.path, equals: test.value };
  if (from.in === "toolArgument" && from.calls !== "last") return { kind: "toolArgument", name: from.tool, path: from.path, equals: test.value, match: from.calls === "every" ? "all" : "any" };
  return rule;
}

/** Fields that are still empty, in words. The parser answers everything else. */
function missingPart(rule: Rule): string | null {
  const tool = (name: string | undefined) => name?.trim() ? null : "Choose a tool.";
  if (rule.kind === "output") return rule.operation === "equals" || rule.value.trim() ? null : "Enter the text to look for.";
  if (rule.kind === "tools") return rule.names.some(name => name.trim()) ? null : "Choose at least one tool.";
  if (rule.kind === "toolCount") return tool(rule.name);
  if (rule.kind === "calls") return !rule.calls.length ? "Add at least one call." : rule.calls.some(call => !call.name.trim()) ? "Name the tool in every call." : rule.calls.some(call => call.args && call.args.value === undefined) ? "Correct the arguments of every call." : null;
  if (rule.kind === "reported") return rule.name.trim() ? null : "Enter the name your code reports.";
  if (rule.kind === "budget" || rule.kind === "errors") return Number.isFinite(rule.max) ? null : "Enter a limit.";
  if (rule.kind === "limit") return rule.min === undefined && rule.max === undefined ? "Enter a limit." : null;
  if (rule.kind === "shape") return "tool" in rule.from ? tool(rule.from.tool) : null;
  if (rule.kind !== "value") return null;
  return ("tool" in rule.from ? tool(rule.from.tool) : null) ?? missingTest(rule.test);
}
function missingTest(test: ValueRule["test"]): string | null {
  if ("text" in test && !test.text.trim()) return "Enter the text to look for.";
  if ("texts" in test && (!test.texts.length || test.texts.some(text => !text.trim()))) return "Enter every text or remove the empty ones.";
  if (test.is === "pattern" && !test.pattern.trim()) return "Enter a pattern.";
  if (test.is === "equals" && test.value === undefined) return "Enter the expected value.";
  if (test.is === "oneOf" && (!test.values.length || test.values.includes(undefined))) return "Enter every expected value or remove the empty ones.";
  const numbers = test.is === "atLeast" || test.is === "atMost" ? [test.number] : test.is === "between" ? [test.min, test.max] : test.is === "similar" ? [test.min] : [];
  if (numbers.some(value => typeof value !== "number" || !Number.isFinite(value))) return "Enter a number.";
  return test.is === "length" && test.min === undefined && test.max === undefined ? "Enter a length." : null;
}

export type CheckedRule = { ok: true; rule: Rule } | { ok: false; problem: string };
/**
 * The rule that would be saved, or what is still wrong with it. `saved` is the check before any edit. It stays exactly as
 * it was until someone changes it, and a check of a newer kind keeps its kind, so its results stay comparable.
 */
export function readCheck(draft: Rule, saved?: Rule): CheckedRule {
  if (draft === saved) return { ok: true, rule: draft };
  const missing = missingPart(draft);
  if (missing) return { ok: false, problem: missing };
  try { return { ok: true, rule: draft.kind === "rubric" ? parseRule(buildRubric({ ...draft, threshold: String(draft.threshold) })) : parseRule(saved && isNewCodeRule(saved) ? draft : simplifyRule(draft)) }; }
  catch (error) { return { ok: false, problem: sentence(error instanceof Error ? error.message : "This check is not complete") }; }
}
const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1).replace(/\.$/, "")}.`;
