import type { BudgetMetric, LimitRule, Rule } from "../../../../../src/evaluations/protocol";
import { Select } from "../../ui/input";
import { FormGrid, NumberField, ToolField, type RuleForm, type RuleFormProps } from "./form";

type Measure = LimitRule["measure"] | Exclude<BudgetMetric, "toolCalls"> | "errors";
const MEASURES: Array<[Measure, string]> = [["errors", "Failed steps"], ["toolCalls", "Tool calls"], ["sameCalls", "Calls with the same input"], ["modelCalls", "Model calls"], ["totalTokens", "Tokens"], ["inputTokens", "Input tokens"], ["outputTokens", "Output tokens"],
  ["durationMs", "Duration in ms"], ["costUsd", "Cost in USD"], ["toolTimeTotalMs", "Time of all tool calls in ms"], ["toolTimeSlowestMs", "Slowest tool call in ms"]];
const isLimit = (measure: Measure): measure is LimitRule["measure"] => ["modelCalls", "toolCalls", "sameCalls", "toolTimeTotalMs", "toolTimeSlowestMs"].includes(measure);
type LimitLike = Extract<Rule, { kind: "limit" | "budget" | "errors" }>;
const measureOf = (rule: LimitLike): Measure => rule.kind === "limit" ? rule.measure : rule.kind === "errors" ? "errors" : rule.metric;

function build(measure: Measure, { min, max, tool }: { min?: number; max?: number; tool?: string }): LimitLike {
  const top = max as number;
  if (measure === "errors") return { kind: "errors", max: top };
  if (!isLimit(measure)) return { kind: "budget", metric: measure, max: top };
  return { kind: "limit", measure, ...(tool && measure !== "modelCalls" ? { tool } : {}), ...(min === undefined || measure === "sameCalls" ? {} : { min }), ...(max === undefined ? {} : { max }) };
}
function LimitForm({ rule: given, onChange, facts }: RuleFormProps) {
  const rule = given as LimitLike, measure = measureOf(rule), limit = rule.kind === "limit" ? rule : null;
  const now = { min: limit?.min, max: rule.max, tool: limit?.tool }, whole = !measure.endsWith("Ms") && measure !== "costUsd";
  return <FormGrid>
    <label className="check-field"><span className="rp-field-label">Measure</span>
      <Select value={measure} onChange={event => onChange(build(event.target.value as Measure, now))}>{MEASURES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</Select></label>
    {limit && measure !== "modelCalls" && <ToolField value={limit.tool ?? ""} facts={facts} label="Tool (optional)" hint={measure === "sameCalls" ? "Leave it empty to look at every tool." : "Leave it empty to count every tool."} onChange={tool => onChange(build(measure, { ...now, tool }))} />}
    <NumberField label="At most" min={measure === "sameCalls" ? 1 : 0} step={whole ? "1" : "any"} value={rule.max} onChange={max => onChange(build(measure, { ...now, max }))}
      hint={measure === "errors" ? "0 means that no step may fail." : measure === "sameCalls" ? "An agent that waits for something may ask again. Allow as many tries as it needs." : measure === "costUsd" ? "Where a model call reports no cost, its list price counts. A model without a list price cannot be checked." : undefined} />
    {limit && measure !== "sameCalls" && <NumberField label="At least (optional)" min={0} step={whole ? "1" : "any"} value={limit.min} onChange={min => onChange(build(measure, { ...now, min }))} />}
  </FormGrid>;
}
export const limitForm: RuleForm<"limit"> = { kind: "limit", title: "Limit", ready: true, create: () => ({ kind: "limit", measure: "toolCalls" }), Form: LimitForm };
