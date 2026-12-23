import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Plus, X } from "lucide-react";
import type { Rule } from "../../../../../src/evaluations/protocol";
import { Button } from "../../ui/button";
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
/** Told about fields whose text is not part of the check yet, because leaving would lose it and saving would drop it. */
export const UnfinishedText = createContext<(id: string, unfinished: boolean) => void>(() => {});
/** Marks a field with what is still to do. Spread the result on the field. */
export function useUnfinished(problem: string | undefined) {
  const report = useContext(UnfinishedText), id = useId(), unfinished = !!problem;
  useLayoutEffect(() => {
    if (!unfinished) return;
    report(id, true);
    return () => report(id, false);
  }, [report, id, unfinished]);
  return { "data-unfinished": problem };
}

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
  const [text, setText] = useState(value === undefined || !Number.isFinite(value) ? "" : String(value)), [unreadable, setUnreadable] = useState(false);
  const unfinished = useUnfinished(unreadable ? `“${label}” is not a number.` : undefined);
  return <label className="check-field"><span className="rp-field-label">{label}</span>
    <Input type="number" inputMode="decimal" step={step} min={min} value={text} aria-invalid={unreadable || undefined} {...unfinished} onChange={event => {
      // The browser reports half a number, such as "2e", as an empty field.
      setUnreadable(event.target.validity.badInput);
      setText(event.target.value);
      onChange(event.target.value.trim() === "" ? undefined : Number(event.target.value));
    }} />
    {hint && <span className="rp-field-hint">{hint}</span>}
  </label>;
}

type ValueType = "text" | "number" | "boolean" | "null" | "json";
const typeOf = (value: unknown): ValueType => value === undefined || typeof value === "string" ? "text" : typeof value === "number" ? "number" : typeof value === "boolean" ? "boolean" : value === null ? "null" : "json";
/** Text and numbers never match each other, so the type is a choice and not a guess. */
export function ValueField({ label, typeLabel = "Type", value, onChange, parse }: { label: string; typeLabel?: string; value: unknown; onChange: (value: unknown) => void; parse: (text: string) => unknown }) {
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
      <Select aria-label={typeLabel} value={type} onChange={event => { const next = event.target.value as ValueType; setType(next); read(next, next === "boolean" && text !== "true" ? "false" : text); if (next === "boolean" && text !== "true") setText("false"); }}>
        <option value="text">Text</option><option value="number">Number</option><option value="boolean">True or false</option><option value="null">Null</option><option value="json">JSON</option>
      </Select></label>
    {type !== "null" && <label className="check-field"><span className="rp-field-label">{label}</span>
      {type === "boolean" ? <Select value={text === "true" ? "true" : "false"} onChange={event => { setText(event.target.value); read(type, event.target.value); }}><option value="true">true</option><option value="false">false</option></Select>
        : type === "json" || type === "text" ? <textarea className={`check-textarea${type === "json" ? " font-mono" : ""}`} rows={type === "json" || text.includes("\n") ? 3 : 1} value={text} aria-invalid={!!problem} aria-describedby={problem ? problemId : undefined} onChange={event => { setText(event.target.value); read(type, event.target.value); }} />
          : <Input value={text} maxLength={4096} inputMode="decimal" aria-invalid={!!problem} aria-describedby={problem ? problemId : undefined} onChange={event => { setText(event.target.value); read(type, event.target.value); }} />}
      {problem && <span id={problemId} className="check-problem">{problem}</span>}</label>}
  </div>;
}

/** One row for each value, so a value may hold a line break, be empty, or be text that looks like a number. */
export function ListField<T>({ label, hint, values, onChange, blank, max, children }: {
  label: string; hint: string; values: readonly T[]; onChange: (values: T[]) => void; blank: T; max: number; children: (value: T, label: string, onChange: (value: T) => void) => ReactNode;
}) {
  const [keys, setKeys] = useState(() => values.map((_, index) => index)), [next, setNext] = useState(values.length), rows = useRef<HTMLDivElement>(null), adding = useRef(false);
  useEffect(() => {
    if (!adding.current) return;
    adding.current = false;
    [...rows.current?.querySelectorAll<HTMLElement>("textarea") ?? []].at(-1)?.focus();
  }, [values.length]);
  return <div ref={rows} role="group" aria-label={label} className="check-wide check-values">
    {values.map((value, index) => <div key={keys[index]} className="check-value-row">
      {children(value, `${label} ${index + 1}`, changed => onChange(values.map((item, at) => at === index ? changed : item)))}
      <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove ${label.toLowerCase()} ${index + 1}`} onClick={() => { onChange(values.filter((_, at) => at !== index)); setKeys(keys.filter((_, at) => at !== index)); }}><X aria-hidden="true" /></Button></div>)}
    <div className="flex flex-wrap items-center gap-2">{values.length < max && <Button type="button" variant="outline" size="sm" onClick={() => { adding.current = true; onChange([...values, blank]); setKeys([...keys, next]); setNext(next + 1); }}><Plus aria-hidden="true" />Add another</Button>}<span className="rp-field-hint">{hint}</span></div>
  </div>;
}
