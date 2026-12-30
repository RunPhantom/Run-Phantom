import type { Rule } from "../../../../src/evaluations/protocol";
import type { RunFacts } from "./run-facts";
import { newRubricDraft } from "./rule-forms/rubric";

export interface CheckOption { id: string; label: string; hint: string; words: string; create: (facts: RunFacts) => Rule }
interface CheckGroup { title: string; options: CheckOption[] }
const jsonSource = ({ jsonInText }: RunFacts, path = "") => ({ in: "responseJson" as const, path, ...(jsonInText ? { inText: true as const } : {}) });
const only = (names: readonly string[]) => names.length === 1 ? names[0] : "";

/** Each entry says what it checks. Nobody needs to know the name of a check type. */
export const CHECK_GROUPS: CheckGroup[] = [
  { title: "Response", options: [
    { id: "contains", label: "Response contains some text", hint: "An amount, a name or a phrase that must be there.", words: "includes says mentions output", create: () => ({ kind: "output", operation: "contains", value: "" }) },
    { id: "not-contains", label: "Response does not contain some text", hint: "Words the agent must never write, also not before a tool call.", words: "excludes avoids output", create: () => ({ kind: "output", operation: "notContains", value: "" }) },
    { id: "equals", label: "Response is exactly some text", hint: "Only for replies that never vary.", words: "same equal output", create: () => ({ kind: "value", from: { in: "response" }, test: { is: "equals", value: undefined } }) },
    { id: "pattern", label: "Response matches a pattern", hint: "Text with slots, for example {any}${number}{any}.", words: "regex format slot output", create: () => ({ kind: "value", from: { in: "response" }, test: { is: "pattern", pattern: "" } }) },
    { id: "similar", label: "Response is similar to some text", hint: "Common words in the same order, in percent. No model is asked.", words: "close alike fuzzy rouge bleu levenshtein distance reference output", create: () => ({ kind: "value", from: { in: "response" }, test: { is: "similar", text: "", min: 80 } }) },
    { id: "json-field", label: "A field in the response JSON has a value", hint: "Compare text, a number, true or false, or a list.", words: "path property equals between range", create: facts => ({ kind: "value", from: jsonSource(facts, facts.responseFields[0]), test: { is: "equals", value: undefined } }) },
    { id: "shape", label: "Response JSON has the right shape", hint: "List the fields and their types.", words: "schema structure fields types", create: facts => ({ kind: "shape", from: jsonSource(facts), shape: { type: "object", fields: {} } }) },
    { id: "json-in-text", label: "Response contains JSON", hint: "In a code block or between other text.", words: "extract markdown fence parse valid", create: () => ({ kind: "value", from: { in: "responseJson", path: "", inText: true }, test: { is: "exists" } }) },
    { id: "json", label: "Response is valid JSON", hint: "The whole response, and nothing else.", words: "parse", create: () => ({ kind: "json" }) },
  ] },
  { title: "Tools", options: [
    { id: "called", label: "A tool is called", hint: "At least once. A call that fails counts too.", words: "required uses", create: facts => ({ kind: "tools", operation: "required", names: facts.tools.length === 1 ? [...facts.tools] : [] }) },
    { id: "works", label: "A tool is called and works", hint: "One call without an error is enough, so a retry may fix a failure.", words: "succeeds success required result error failure retry", create: facts => ({ kind: "calls", order: "any", extra: "allow", calls: [{ name: only(facts.tools), succeeded: true }] }) },
    { id: "never-called", label: "A tool is never called", hint: "For actions that must not happen.", words: "forbidden not avoid", create: () => ({ kind: "tools", operation: "forbidden", names: [] }) },
    { id: "only-tools", label: "Only these tools may be called", hint: "Anything else fails.", words: "allowed permitted", create: facts => ({ kind: "tools", operation: "allowed", names: facts.tools.slice(0, 20) }) },
    { id: "count", label: "A tool is called at most a number of times", hint: "Catches repeated work, such as a second refund for one order.", words: "limit repeat twice duplicate same", create: facts => ({ kind: "toolCount", name: only(facts.tools), groupBy: "", max: 1 }) },
    { id: "repeats", label: "No call is repeated with the same input", hint: "Finds an agent that goes in circles, whichever tool it calls. You set how often is too often.", words: "loop stuck circles duplicate identical again", create: () => ({ kind: "limit", measure: "sameCalls" }) },
    { id: "order", label: "Tools are called in this order", hint: "Other calls may happen in between.", words: "sequence before after", create: () => ({ kind: "tools", operation: "sequence", names: [] }) },
    { id: "path", label: "The run uses an exact tool path", hint: "Every call, with the arguments you choose.", words: "trajectory calls exact", create: () => ({ kind: "calls", order: "same", extra: "forbid", calls: [] }) },
    { id: "argument", label: "A tool is given the right value", hint: "Compare one argument of the call.", words: "argument input parameter", create: facts => ({ kind: "value", from: { in: "toolArgument", tool: only(facts.tools), path: "", calls: "every" }, test: { is: "equals", value: undefined } }) },
    { id: "declared", label: "Tool calls fit what the tool declares", hint: "Finds missing fields and wrong types without a model, and invented fields if the tool forbids extra ones.", words: "schema valid arguments parameters input json types hallucinated", create: () => ({ kind: "toolInput" }) },
    { id: "result", label: "A tool returns the right value", hint: "Compare one field of the result.", words: "result output response returned", create: facts => ({ kind: "value", from: { in: "toolResult", tool: only(facts.tools), path: "", calls: "every" }, test: { is: "equals", value: undefined } }) },
  ] },
  { title: "Limits", options: [
    { id: "errors", label: "No step fails", hint: "Or allow a fixed number of failed steps.", words: "errors failure", create: () => ({ kind: "errors", max: 0 }) },
    { id: "tokens", label: "Uses at most a number of tokens", hint: "Input, output or both.", words: "budget usage", create: () => ({ kind: "budget", metric: "totalTokens", max: undefined as unknown as number }) },
    { id: "duration", label: "Finishes within a time", hint: "The whole run, or its tool calls.", words: "latency slow speed ms duration", create: () => ({ kind: "budget", metric: "durationMs", max: undefined as unknown as number }) },
    { id: "cost", label: "Costs at most an amount", hint: "Uses the cost that each model call reported, or else its list price.", words: "price usd money budget", create: () => ({ kind: "budget", metric: "costUsd", max: undefined as unknown as number }) },
    { id: "model-calls", label: "Makes at most a number of model calls", hint: "Catches agents that loop.", words: "llm steps loop", create: () => ({ kind: "limit", measure: "modelCalls" }) },
  ] },
  { title: "Judge", options: [
    { id: "judge", label: "A model judges the response", hint: "Sends data to the provider, inside a limit that you set.", words: "llm rubric quality openai anthropic", create: () => ({ kind: "rubric", ...newRubricDraft(), threshold: 1 }) },
  ] },
  { title: "Your code", options: [
    { id: "reported", label: "A check from your own code passes", hint: "Your agent reports it as a span event.", words: "reported custom event runphantom.check", create: facts => ({ kind: "reported", name: only(facts.reported) }) },
  ] },
];

export function findChecks(query: string, without: readonly string[] = []): CheckGroup[] {
  const wanted = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return CHECK_GROUPS.map(group => ({ ...group, options: group.options.filter(({ id, label, hint, words }) => {
    const text = `${group.title} ${label} ${hint} ${words}`.toLowerCase();
    return !without.includes(id) && wanted.every(word => text.includes(word));
  }) })).filter(group => group.options.length);
}
