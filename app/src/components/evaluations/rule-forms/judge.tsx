import { useId } from "react";
import type { RubricRule } from "../../../../../src/evaluations/protocol";
import { COMPARISON_MODELS } from "../../../../../src/prompts/comparison-types";
import { Input, Select } from "../../ui/input";
import { RubricPresets } from "../RubricPresets";
import { FormGrid, NumberField, type RuleFormProps } from "./form";

export function JudgeForm({ rule: given, onChange }: RuleFormProps) {
  const rule = given as RubricRule, models = useId();
  return <FormGrid>
    <label className="check-field"><span className="rp-field-label">Judge provider</span>
      <Select value={rule.provider} onChange={event => onChange({ ...rule, provider: event.target.value as RubricRule["provider"] })}><option value="openai">OpenAI</option><option value="anthropic">Anthropic</option>{rule.provider === "local" && <option value="local">Local model</option>}</Select></label>
    <label className="check-field"><span className="rp-field-label">Judge model</span>
      <Input value={rule.model} maxLength={128} list={models} placeholder="Exact model ID" onChange={event => onChange({ ...rule, model: event.target.value.trim() })} />
      <datalist id={models}>{COMPARISON_MODELS.filter(model => model.provider === rule.provider).map(model => <option key={model.model} value={model.model} />)}</datalist></label>
    <div className="check-wide"><RubricPresets hasText={!!rule.rubric} onApply={rubric => onChange({ ...rule, rubric })} /></div>
    <label className="check-field check-wide"><span className="rp-field-label">Rubric</span><textarea className="check-textarea" rows={5} maxLength={2000} value={rule.rubric} onChange={event => onChange({ ...rule, rubric: event.target.value })} /></label>
    <NumberField label="Passing score" min={0} step="0.05" value={rule.threshold} onChange={threshold => onChange({ ...rule, threshold: threshold as number })} hint="From 0 to 1." />
    <p className="evaluation-hint check-wide">A preview never asks a judge. Starting an experiment asks for permission first and shows what is sent.</p>
  </FormGrid>;
}
