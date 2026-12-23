import { useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import type { Shape, ShapeRule, Snapshot, ValueSource } from "../../../../../src/evaluations/protocol";
import { draftShape } from "../../../../../src/evaluations/checks/shape-draft";
import { evidenceLoss } from "../../../../../src/evaluations/checks/tool-evidence";
import { selectPath } from "../../../../../src/verification/state-select";
import { Button } from "../../ui/button";
import { Input, Select } from "../../ui/input";
import { responseJson, type RunFacts } from "../run-facts";
import { FormGrid, NumberField, useUnfinished, type RuleForm, type RuleFormProps } from "./form";
import { SourceFields } from "./value";

const TYPES: Array<[Shape["type"], string]> = [["string", "text"], ["number", "number"], ["integer", "whole number"], ["boolean", "true or false"], ["null", "null"], ["object", "object"], ["array", "list"], ["any", "anything"]];
function newShape(type: Shape["type"], before: Shape): Shape {
  const options = { ...(before.optional ? { optional: true as const } : {}), ...(before.nullable ? { nullable: true as const } : {}) };
  if (type === "object") return { type, fields: {}, ...options };
  if (type === "array") return { type, items: { type: "any" }, ...options };
  return { type, ...options };
}

/** The value a shape would read in this run, or why there is none to learn from. */
function sample(from: ShapeRule["from"], snapshot: Snapshot): { value: unknown } | { problem: string } {
  let root: unknown;
  if (from.in === "responseJson") {
    const json = responseJson(snapshot);
    if (json?.inText && !from.inText) return { problem: "The JSON in this run stands inside other text. Allow that above to learn from it." };
    root = json?.value;
  }
  else {
    const evidence = snapshot.tools.filter(tool => tool.name === from.tool).map(tool => from.in === "toolArgument" ? tool.arguments : tool.result).filter(item => evidenceLoss(item) === null).at(-1);
    root = evidence && "format" in evidence && evidence.format === "text" ? undefined : evidence?.value;
  }
  if (root === undefined) return { problem: from.in === "responseJson" ? "The response in this run is not a JSON object or list." : `This run holds no readable JSON for ${from.tool || "this tool"}.` };
  const found = selectPath(root, from.path);
  return found.found ? { value: found.value } : { problem: `This run has no field ${from.path}.` };
}

function ShapeForm({ rule: given, onChange, facts }: RuleFormProps) {
  const { snapshot } = facts, rule = given as ShapeRule, [note, setNote] = useState(""), [learned, setLearned] = useState(0);
  function learn(snapshot: Snapshot) {
    const found = sample(rule.from, snapshot);
    if ("problem" in found) return setNote(found.problem);
    const draft = draftShape(found.value);
    if (!draft.ok) return setNote(`${draft.reason}.`);
    onChange({ ...rule, shape: draft.shape });
    setLearned(count => count + 1);
    setNote(draft.loosened.length ? `Learned from this run. Accepts anything at ${draft.loosened.slice(0, 3).join(", ")}${draft.loosened.length > 3 ? ` and ${draft.loosened.length - 3} more` : ""}, because this run does not show what belongs there.` : "Learned from this run. Loosen what may differ in other runs.");
  }
  return <FormGrid>
    <SourceFields from={rule.from} facts={facts} allowText={false} onChange={from => onChange({ ...rule, from: from as Exclude<ValueSource, { in: "response" }> })} />
    {snapshot && <div className="check-wide space-y-2"><Button type="button" variant="outline" size="sm" onClick={() => learn(snapshot)}>Learn from this run</Button>{note && <p role="status" className="evaluation-hint">{note}</p>}</div>}
    <div className="check-wide check-shape" key={learned}><ShapeNode shape={rule.shape} label="The value" onChange={shape => onChange({ ...rule, shape })} /></div>
  </FormGrid>;
}

function ShapeNode({ shape, label, onChange, onRename, isTaken, onRemove }: { shape: Shape; label: string; onChange: (shape: Shape) => void; onRename?: (name: string) => void; isTaken?: (name: string) => boolean; onRemove?: () => void }) {
  const [name, setName] = useState(label), [added, setAdded] = useState("");
  // A field keeps its row while its name is typed, although the name is what the shape is keyed by.
  const [rows, setRows] = useState<Record<string, string>>({}), nextRow = useRef(0);
  const flag = (key: "optional" | "nullable", on: boolean) => { const { [key]: _old, ...rest } = shape; onChange((on ? { ...rest, [key]: true } : rest) as Shape); };
  const shown = onRename ? name : label, taken = name !== label && (!name.trim() || !!isTaken?.(name));
  const rename = useUnfinished(taken ? "Another field already has this name, or the name is empty." : undefined), another = useUnfinished(added.trim() ? `Add the field “${added.trim()}” or clear it.` : undefined);
  return <div className="check-shape-node" role="group" aria-label={shown}>
    <div className="check-shape-row">
      {onRename ? <Input aria-label="Field name" className="font-mono" value={name} maxLength={128} aria-invalid={taken} {...rename} onChange={event => { const next = event.target.value; setName(next); if (next !== label && next.trim() && !isTaken?.(next)) onRename(next); }} />
        : <span className="check-shape-name">{label}</span>}
      <Select aria-label={`Type of ${shown}`} value={shape.type} onChange={event => onChange(newShape(event.target.value as Shape["type"], shape))}>{TYPES.map(([type, text]) => <option key={type} value={type}>{text}</option>)}</Select>
      {onRemove && <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove field ${shown}`} onClick={onRemove}><X aria-hidden="true" /></Button>}
      <div className="check-shape-flags">
        {onRemove && <label className="check-toggle"><input type="checkbox" checked={!shape.optional} onChange={event => flag("optional", !event.target.checked)} />Required</label>}
        <label className="check-toggle"><input type="checkbox" checked={!!shape.nullable} onChange={event => flag("nullable", event.target.checked)} />Can be null</label>
      </div>
    </div>
    {taken && <p className="check-problem">Another field already has this name, or the name is empty.</p>}
    {shape.type === "object" && <div className="check-shape-children">
      {Object.entries(shape.fields).map(([field, child]) => <ShapeNode key={rows[field] ?? field} shape={child} label={field} onChange={next => onChange({ ...shape, fields: { ...shape.fields, [field]: next } })}
        onRemove={() => { const { [field]: _gone, ...fields } = shape.fields; onChange({ ...shape, fields }); }}
        isTaken={next => Object.hasOwn(shape.fields, next)}
        onRename={next => { setRows({ ...rows, [next]: rows[field] ?? field }); onChange({ ...shape, fields: Object.fromEntries(Object.entries(shape.fields).map(([key, value]) => [key === field ? next : key, value])) }); }} />)}
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label={`New field in ${shown}`} className="check-new-field font-mono" placeholder="New field" {...another} value={added} maxLength={128} onChange={event => setAdded(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); addField(); } }} />
        <Button type="button" variant="outline" size="sm" disabled={!added.trim() || Object.hasOwn(shape.fields, added.trim())} onClick={addField}><Plus aria-hidden="true" />Add field</Button>
        <label className="check-toggle"><input type="checkbox" checked={shape.extra !== "forbid"} onChange={event => { const { extra: _old, ...rest } = shape; onChange(event.target.checked ? rest : { ...rest, extra: "forbid" }); }} />Other fields are fine</label>
      </div>
    </div>}
    {shape.type === "array" && <div className="check-shape-children">
      <div className="check-form-grid"><NumberField label="At least" min={0} step="1" value={shape.minItems} onChange={minItems => onChange(items(shape, minItems, shape.maxItems))} hint={shape.minItems ? undefined : "An empty list passes. Enter 1 to refuse it."} />
        <NumberField label="At most" min={0} step="1" value={shape.maxItems} onChange={maxItems => onChange(items(shape, shape.minItems, maxItems))} /></div>
      <ShapeNode shape={shape.items} label="Each entry" onChange={next => onChange({ ...shape, items: next })} />
    </div>}
  </div>;
  function addField() {
    const field = added.trim();
    if (shape.type !== "object" || !field || Object.hasOwn(shape.fields, field)) return;
    onChange({ ...shape, fields: { ...shape.fields, [field]: { type: "string" } } });
    setRows({ ...rows, [field]: `new-${nextRow.current++}` }); setAdded("");
  }
}
function items({ minItems: _min, maxItems: _max, ...rest }: Extract<Shape, { type: "array" }>, minItems?: number, maxItems?: number): Shape {
  return { ...rest, ...(minItems === undefined ? {} : { minItems }), ...(maxItems === undefined ? {} : { maxItems }) };
}

export const shapeForm: RuleForm<"shape"> = { kind: "shape", title: "JSON shape", ready: true, create: () => ({ kind: "shape", from: { in: "responseJson", path: "" }, shape: { type: "object", fields: {} } }), Form: ShapeForm };
