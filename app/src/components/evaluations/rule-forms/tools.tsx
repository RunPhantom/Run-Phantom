import { useState } from "react";
import { Plus, X } from "lucide-react";
import type { Rule } from "../../../../../src/evaluations/protocol";
import { Button } from "../../ui/button";
import { Input, Select } from "../../ui/input";
import { FormGrid, NumberField, SuggestField, ToolField, useUnfinished, type RuleFormProps } from "./form";

type ToolsRule = Extract<Rule, { kind: "tools" }>;
const OPERATIONS: Array<[ToolsRule["operation"], string]> = [["required", "are called"], ["forbidden", "are never called"], ["allowed", "are the only tools that may be called"], ["sequence", "are called in this order"], ["exact", "are the exact calls, in order"], ["unordered", "are the exact calls, in any order"]];
const UNIQUE: readonly ToolsRule["operation"][] = ["required", "forbidden", "allowed"];

export function ToolsForm({ rule: given, onChange, facts }: RuleFormProps) {
  const rule = given as ToolsRule, [other, setOther] = useState(""), unique = UNIQUE.includes(rule.operation);
  const set = (names: string[], operation = rule.operation) => onChange({ ...rule, operation, names: UNIQUE.includes(operation) ? [...new Set(names)] : names });
  const another = useUnfinished(other.trim() ? `Add the tool “${other.trim()}” or clear it.` : undefined);
  const add = (name: string) => { if (name.trim() && rule.names.length < 20) set([...rule.names, name.trim()]); };
  const offered = facts.tools.filter(name => !unique || !rule.names.includes(name));
  return <FormGrid>
    <div className="check-wide space-y-2" role="group" aria-label="Tools">
      <span className="rp-field-label">Tools</span>
      <ul className="check-chips">{rule.names.map((name, index) => <li key={index}><span className="check-chip"><code>{name}</code>
        <button type="button" aria-label={`Remove ${name}`} onClick={() => set(rule.names.filter((_, at) => at !== index))}><X aria-hidden="true" /></button></span></li>)}
      {offered.map(name => <li key={`add-${name}`}><button type="button" className="check-chip check-chip-add" onClick={() => add(name)}><Plus aria-hidden="true" /><code>{name}</code></button></li>)}</ul>
      <div className="flex gap-2"><Input aria-label="Another tool" value={other} maxLength={128} placeholder="Another tool" {...another} onChange={event => setOther(event.target.value)}
        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); add(other); setOther(""); } }} />
      <Button type="button" variant="outline" disabled={!other.trim()} onClick={() => { add(other); setOther(""); }}>Add tool</Button></div>
    </div>
    <label className="check-field check-wide"><span className="rp-field-label">Condition</span>
      <Select value={rule.operation} onChange={event => set(rule.names, event.target.value as ToolsRule["operation"])}>{OPERATIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</Select></label>
  </FormGrid>;
}

export function CountForm({ rule: given, onChange, facts }: RuleFormProps) {
  const rule = given as Extract<Rule, { kind: "toolCount" }>;
  return <FormGrid>
    <ToolField value={rule.name} facts={facts} onChange={name => onChange({ ...rule, name })} />
    <NumberField label="At most" min={0} step="1" value={rule.max} onChange={max => onChange({ ...rule, max: max as number })} hint="Failed calls count too." />
    <SuggestField label="With the same (optional)" value={rule.groupBy} options={facts.inputs[rule.name] ?? []} placeholder="orderId" onChange={groupBy => onChange({ ...rule, groupBy })}
      hint="A text argument that retries share, such as an ID. Leave it empty to count every call." />
  </FormGrid>;
}
