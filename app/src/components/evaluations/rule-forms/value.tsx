import type { ValueRule, ValueSource, ValueTest } from "../../../../../src/evaluations/protocol";
import { VALUE_LIMITS } from "../../../../../src/evaluations/checks/value";
import { parseUniqueJsonEvidence } from "../../../../../src/evaluations/json-evidence";
import { Select } from "../../ui/input";
import type { RunFacts } from "../run-facts";
import { FormGrid, ListField, NumberField, SuggestField, ToolField, ValueField, type RuleForm, type RuleFormProps } from "./form";

type Is = ValueTest["is"];
const TESTS: Array<[Is, string]> = [["contains", "contains"], ["notContains", "does not contain"], ["equals", "is exactly"], ["containsAny", "contains any of"], ["oneOf", "is one of"], ["startsWith", "starts with"], ["endsWith", "ends with"],
  ["pattern", "matches a pattern"], ["similar", "is similar to"], ["atLeast", "is at least"], ["atMost", "is at most"], ["between", "is between"], ["length", "has a length"], ["type", "has the type"], ["exists", "exists"]];
const NEED_JSON: readonly Is[] = ["atLeast", "atMost", "between", "type"];
const TYPES = [["string", "text"], ["number", "a number"], ["integer", "a whole number"], ["boolean", "true or false"], ["null", "null"], ["array", "a list"], ["object", "an object"]] as const;
const blank = undefined as unknown;

/** Keeps the words when the new test also looks for text. */
function newTest(is: Is, before: ValueTest): ValueTest {
  const values = "text" in before ? [before.text] : "texts" in before ? before.texts : before.is === "equals" ? [before.value] : before.is === "oneOf" ? before.values : before.is === "pattern" ? [before.pattern.replace(/\{\{|\}\}/g, brace => brace[0])] : [];
  const texts = values.filter(value => typeof value === "string" && value !== "") as string[], text = texts[0] ?? "";
  const kept = <K extends "ignoreCase" | "wholeWords" | "ignoreTypography">(name: K): { [P in K]?: true } => (before as { [P in K]?: true })[name] ? { [name]: true } as { [P in K]?: true } : {};
  const fold = kept("ignoreCase"), style = { ...fold, ...kept("ignoreTypography") }, search = { ...style, ...kept("wholeWords") };
  switch (is) {
    case "contains": case "notContains": return { is, text, ...search };
    case "startsWith": case "endsWith": return { is, text, ...style };
    case "containsAny": return { is, texts: texts.length ? texts : [""], ...search };
    case "pattern": return { is, pattern: text.replace(/[{}]/g, "$&$&"), ...fold };
    case "similar": return { is, text, min: 80 };
    case "equals": return { is, value: text || blank };
    case "oneOf": return { is, values: values.length ? [...values] : [blank] };
    case "atLeast": case "atMost": return { is, number: blank as number };
    case "between": return { is, min: blank as number, max: blank as number };
    case "type": return { is, type: "string" };
    case "length": case "exists": return { is };
  }
}

export function pathOptions(from: ValueSource, facts: RunFacts): string[] {
  if (from.in === "responseJson") return facts.responseFields;
  if (from.in === "response") return [];
  return (from.in === "toolArgument" ? facts.inputs : facts.results)[from.tool] ?? [];
}
const SOURCES: Array<[ValueSource["in"], string]> = [["response", "Response text"], ["responseJson", "A field in the response JSON"], ["toolArgument", "What a tool was given"], ["toolResult", "What a tool returned"]];
export function newSource(kind: ValueSource["in"], before: ValueSource, facts: RunFacts): ValueSource {
  if (kind === "response") return { in: kind };
  if (kind === "responseJson") return { in: kind, path: "", ...(facts.jsonInText ? { inText: true } : {}) };
  return { in: kind, tool: "tool" in before ? before.tool : facts.tools.length === 1 ? facts.tools[0] : "", path: "", calls: "calls" in before ? before.calls : "every" };
}
/** Where the value comes from. `allowText` is off for checks that need JSON. */
export function SourceFields<S extends ValueSource>({ from, facts, allowText, onChange, everyCall }: { from: S; facts: RunFacts; allowText: boolean; onChange: (from: ValueSource) => void; everyCall?: boolean }) {
  return <>
    <label className="check-field"><span className="rp-field-label">Look at</span>
      <Select value={from.in} onChange={event => onChange(newSource(event.target.value as ValueSource["in"], from, facts))}>
        {SOURCES.filter(([kind]) => allowText || kind !== "response").map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
      </Select></label>
    {"tool" in from && <ToolField value={from.tool} facts={facts} onChange={tool => onChange({ ...from, tool })} />}
    {from.in !== "response" && <SuggestField label="Field" value={(from as { path: string }).path} options={pathOptions(from, facts)} placeholder="order.status" hint="Names joined by dots. Leave it empty to read the whole value."
      onChange={path => onChange({ ...from, path } as ValueSource)} />}
    {from.in === "responseJson" && <label className="check-toggle check-wide"><input type="checkbox" checked={!!from.inText} onChange={event => onChange({ in: "responseJson", path: from.path, ...(event.target.checked ? { inText: true } : {}) })} />JSON may stand in a code block or between other text</label>}
    {"calls" in from && <label className="check-field"><span className="rp-field-label">Which calls</span>
      <Select value={everyCall ? "every" : from.calls} disabled={everyCall} onChange={event => onChange({ ...from, calls: event.target.value as "any" | "every" | "last" })}>
        <option value="every">Every call</option><option value="any">At least one call</option><option value="last">The last call</option>
      </Select>{everyCall && <span className="rp-field-hint">“Does not contain” always covers every call.</span>}</label>}
  </>;
}

function ValueForm({ rule: given, onChange, facts }: RuleFormProps) {
  const rule = given as ValueRule, { from, test } = rule;
  const set = (next: Partial<ValueRule>) => {
    const merged = { ...rule, ...next };
    // Both are refused when saving, so the form never leaves them behind.
    if (merged.from.in === "response" && NEED_JSON.includes(merged.test.is)) merged.test = newTest("contains", merged.test);
    if (merged.test.is === "notContains" && "calls" in merged.from) merged.from = { ...merged.from, calls: "every" };
    onChange(merged);
  };
  const change = (next: object) => set({ test: { ...test, ...next } as ValueTest });
  return <FormGrid>
    <SourceFields from={from} facts={facts} allowText onChange={next => set({ from: next })} everyCall={test.is === "notContains"} />
    <label className="check-field"><span className="rp-field-label">Condition</span>
      <Select value={test.is} onChange={event => set({ test: newTest(event.target.value as Is, test) })}>
        {TESTS.filter(([is]) => from.in !== "response" || !NEED_JSON.includes(is)).map(([is, label]) => <option key={is} value={is}>{label}</option>)}
      </Select></label>
    {"text" in test && <label className="check-field check-wide"><span className="rp-field-label">Text</span><textarea className="check-textarea" rows={2} value={test.text} onChange={event => change({ text: event.target.value })} /></label>}
    {"texts" in test && <ListField key={test.is} label="Text" hint="Any one of them is enough." values={test.texts} blank="" max={VALUE_LIMITS.MAX_CHOICES} onChange={texts => change({ texts })}>{(text, label, set) => <TextArea label={label} value={text} onChange={set} />}</ListField>}
    {test.is === "pattern" && <label className="check-field check-wide"><span className="rp-field-label">Pattern</span><textarea className="check-textarea font-mono" rows={2} maxLength={256} placeholder="{any}${number}{any}" value={test.pattern} onChange={event => change({ pattern: event.target.value })} />
      <span className="rp-field-hint">Must match the whole text. Use <code>{"{number}"}</code> <code>{"{integer}"}</code> <code>{"{word}"}</code> <code>{"{space}"}</code> <code>{"{any}"}</code>. Write {"{{"} for a brace.</span></label>}
    {test.is === "equals" && (from.in === "response" && isText(test.value)
      ? <label className="check-field check-wide"><span className="rp-field-label">Text</span><textarea className="check-textarea" rows={2} value={test.value ?? ""} onChange={event => change({ value: event.target.value })} /><span className="rp-field-hint">Leave it empty to expect an empty response.</span></label>
      : <div className="check-wide"><ValueField label="Expected value" value={test.value} parse={parseUniqueJsonEvidence} onChange={value => change({ value })} /></div>)}
    {test.is === "oneOf" && <ListField key={`${test.is}-${from.in === "response"}`} label="Expected value" hint="Any one of them is enough." values={test.values} blank={blank} max={VALUE_LIMITS.MAX_CHOICES} onChange={values => change({ values })}>
      {(value, label, set) => from.in === "response" && isText(value) ? <TextArea label={label} value={value ?? ""} onChange={set} /> : <ValueField label={label} typeLabel={`Type of ${label.toLowerCase()}`} value={value} parse={parseUniqueJsonEvidence} onChange={set} />}</ListField>}
    {test.is === "similar" && <NumberField label="Lowest similarity in percent" min={1} step="1" value={test.min} onChange={min => change({ min })} hint="Counts common words in the same order. Signs and symbols do not count, so “-5” is like “5”. One changed amount or “not” hardly changes the number, so add a check for what has to be right." />}
    {(test.is === "atLeast" || test.is === "atMost") && <NumberField key={test.is} label="Number" value={test.number} onChange={value => change({ number: value })} />}
    {test.is === "between" && <><NumberField label="From" value={test.min} onChange={min => change({ min })} /><NumberField label="To" value={test.max} onChange={max => change({ max })} /></>}
    {test.is === "length" && <><NumberField label="At least" min={0} step="1" value={test.min} onChange={min => set({ test: bounds(min, test.max) })} /><NumberField label="At most" min={0} step="1" value={test.max} onChange={max => set({ test: bounds(test.min, max) })} /></>}
    {test.is === "type" && <label className="check-field"><span className="rp-field-label">Type</span><Select value={test.type} onChange={event => change({ type: event.target.value })}>{TYPES.map(([type, label]) => <option key={type} value={type}>{label}</option>)}</Select></label>}
    {(("text" in test && test.is !== "similar") || "texts" in test || test.is === "pattern") && <label className="check-toggle check-wide"><input type="checkbox" checked={!test.ignoreCase} onChange={event => {
      const { ignoreCase: _off, ...rest } = test;
      set({ test: (event.target.checked ? rest : { ...rest, ignoreCase: true }) as ValueTest });
    }} />Match upper and lower case</label>}
    {(test.is === "contains" || test.is === "notContains" || test.is === "containsAny") && <Option name="wholeWords" test={test} onChange={next => set({ test: next })}>Whole words and numbers only, so 4 is not found in 14</Option>}
    {(("text" in test && test.is !== "similar") || "texts" in test) && <Option name="ignoreTypography" test={test} onChange={next => set({ test: next })}>Treat curly quotes and long dashes like plain ones</Option>}
  </FormGrid>;
}
function Option({ name, test, onChange, children }: { name: "wholeWords" | "ignoreTypography"; test: ValueTest; onChange: (test: ValueTest) => void; children: string }) {
  return <label className="check-toggle check-wide"><input type="checkbox" checked={name in test} onChange={event => {
    const { [name]: _off, ...rest } = test as ValueTest & Partial<Record<typeof name, true>>;
    onChange((event.target.checked ? { ...rest, [name]: true } : rest) as ValueTest);
  }} />{children}</label>;
}
const bounds = (min?: number, max?: number): ValueTest => ({ is: "length", ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) });
const isText = (value: unknown): value is string | undefined => value === undefined || typeof value === "string";
function TextArea({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <textarea aria-label={label} className="check-textarea" rows={value.includes("\n") ? 3 : 1} value={value} onChange={event => onChange(event.target.value)} />;
}

export const valueForm: RuleForm<"value"> = { kind: "value", title: "Value", ready: true, create: () => ({ kind: "value", from: { in: "response" }, test: { is: "contains", text: "" } }), Form: ValueForm };
