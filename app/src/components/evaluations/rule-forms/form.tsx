import { useId, useState, type ComponentType, type ReactNode } from "react";
import type { Rule } from "../../../../../src/evaluations/protocol";
import { Input, Select } from "../../ui/input";
import type { RunFacts } from "../run-facts";

/** A rule being edited can hold empty fields. `readCheck` says what is missing, and nothing incomplete is ever saved. */
export interface RuleFormProps { rule: Rule; onChange: (rule: Rule) => void; facts: RunFacts }
export interface RuleForm<K extends Rule["kind"] = Rule["kind"]> {
  kind: K; title: string;
  /** False until the form can edit its rule. */
  ready: boolean;
  create: () => Extract<Rule, { kind: K }>;
  Form: ComponentType<RuleFormProps>;
}

export function FormGrid({ children }: { children: ReactNode }) { return <div className="check-form-grid">{children}</div>; }

/** A text field that offers what the run holds and still takes anything else. */
/** Drops spaces around the text, but keeps the one just typed before the next word. */
export function SuggestField({ label, hint, value, options, onChange, placeholder, maxLength = 1024 }: {
  label: string; hint?: string; value: string; options: readonly string[]; onChange: (value: string) => void; placeholder?: string; maxLength?: number;
}) {
  const id = useId(), [typed, setTyped] = useState(value);
  return <label className="check-field"><span className="rp-field-label">{label}</span>
    <Input value={typed.trim() === value ? typed : value} list={options.length ? id : undefined} maxLength={maxLength} placeholder={placeholder} autoComplete="off" onChange={event => { const text = event.target.value; setTyped(text); onChange(options.includes(text) ? text : text.trim()); }} />
    {!!options.length && <datalist id={id}>{options.map(option => <option key={option} value={option} />)}</datalist>}
    {hint && <span className="rp-field-hint">{hint}</span>}
  </label>;
}
export function ToolField({ value, facts, onChange, label = "Tool", hint }: { value: string; facts: RunFacts; onChange: (value: string) => void; label?: string; hint?: string }) {
  return <SuggestField label={label} hint={hint} value={value} options={facts.tools} maxLength={128} onChange={onChange} placeholder={facts.tools[0] ?? "Tool name"} />;
}

/** Keeps what was typed, so a half-written number is not rewritten under the cursor. An empty field is `undefined`. */
export function NumberField({ label, hint, value, onChange, step = "any", min }: { label: string; hint?: string; value: number | undefined; onChange: (value: number | undefined) => void; step?: string; min?: number }) {
  const [text, setText] = useState(value === undefined || !Number.isFinite(value) ? "" : String(value));
  return <label className="check-field"><span className="rp-field-label">{label}</span>
    <Input type="number" inputMode="decimal" step={step} min={min} value={text} onChange={event => {
      setText(event.target.value);
      onChange(event.target.value.trim() === "" ? undefined : Number(event.target.value));
    }} />
    {hint && <span className="rp-field-hint">{hint}</span>}
  </label>;
}

type ValueType = "text" | "number" | "boolean" | "null" | "json";
const typeOf = (value: unknown): ValueType => value === undefined || typeof value === "string" ? "text" : typeof value === "number" ? "number" : typeof value === "boolean" ? "boolean" : value === null ? "null" : "json";
/** Text and numbers never match each other, so the type is a choice and not a guess. */
export function ValueField({ label, value, onChange, parse }: { label: string; value: unknown; onChange: (value: unknown) => void; parse: (text: string) => unknown }) {
  const [type, setType] = useState(() => typeOf(value));
  const [text, setText] = useState(() => typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value, null, typeof value === "object" ? 2 : undefined));
  const [problem, setProblem] = useState("");
  function read(nextType: ValueType, next: string) {
    setProblem("");
    if (nextType === "text") return onChange(next);
    if (nextType === "null") return onChange(null);
    if (nextType === "boolean") return onChange(next === "true");
    if (!next.trim()) return onChange(undefined);
    try {
      const parsed = parse(next);
      if (nextType === "number" && typeof parsed !== "number") throw new Error("Enter a number.");
      onChange(parsed);
    } catch (error) { onChange(undefined); setProblem(nextType === "number" ? "Enter a number." : error instanceof SyntaxError ? "This is not valid JSON." : error instanceof Error ? error.message : "This is not valid JSON."); }
  }
  const problemId = useId();
  return <div className="check-value-field">
    <label className="check-field"><span className="rp-field-label">Type</span>
      <Select value={type} onChange={event => { const next = event.target.value as ValueType; setType(next); read(next, next === "boolean" && text !== "true" ? "false" : text); if (next === "boolean" && text !== "true") setText("false"); }}>
        <option value="text">Text</option><option value="number">Number</option><option value="boolean">True or false</option><option value="null">Null</option><option value="json">JSON</option>
      </Select></label>
    {type !== "null" && <label className="check-field"><span className="rp-field-label">{label}</span>
      {type === "boolean" ? <Select value={text === "true" ? "true" : "false"} onChange={event => { setText(event.target.value); read(type, event.target.value); }}><option value="true">true</option><option value="false">false</option></Select>
        : type === "json" ? <textarea className="check-textarea font-mono" rows={3} maxLength={4096} value={text} aria-invalid={!!problem} aria-describedby={problem ? problemId : undefined} onChange={event => { setText(event.target.value); read(type, event.target.value); }} />
          : <Input value={text} maxLength={4096} inputMode={type === "number" ? "decimal" : undefined} aria-invalid={!!problem} aria-describedby={problem ? problemId : undefined} onChange={event => { setText(event.target.value); read(type, event.target.value); }} />}
      {problem && <span id={problemId} className="check-problem">{problem}</span>}</label>}
  </div>;
}
