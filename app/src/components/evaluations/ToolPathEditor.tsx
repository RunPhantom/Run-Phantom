import { useState } from "react";
import { ArrowDown, ArrowUp, GripVertical, Plus, X } from "lucide-react";
import { EVALUATION_LIMITS as L, type CallExpectation, type CallsRule } from "../../../../src/evaluations/protocol";
import { parseUniqueJsonEvidence } from "../../../../src/evaluations/json-evidence";
import { Button } from "../ui/button";
import { Input, Select } from "../ui/input";
import { shownValue } from "./check-text";
import { useUnfinished, type RuleFormProps } from "./rule-forms/form";
import { EVERY_ENTRY } from "../../../../src/evaluations/checks/json-difference";
import { fieldsOf, isInside } from "./run-facts";

type Mode = "exact" | "partial" | "none";

export function ToolPathEditor({ rule: given, onChange, facts }: RuleFormProps) {
  const rule = given as CallsRule, { calls } = rule;
  const [added, setAdded] = useState(""), [dragged, setDragged] = useState<number | null>(null);
  // Rows keep their own text while someone types, so each needs an identity that survives a move.
  const [keys, setKeys] = useState(() => calls.map((_, index) => index)), [next, setNext] = useState(calls.length);
  const [announcement, setAnnouncement] = useState("");
  const another = useUnfinished(added.trim() ? `Add the call “${added.trim()}” or clear it.` : undefined);
  const set = (list: CallExpectation[]) => onChange({ ...rule, calls: list });
  function move(from: number, to: number) {
    if (to < 0 || to >= calls.length || from === to) return;
    const moved = <T,>(list: readonly T[]) => { const copy = [...list], [item] = copy.splice(from, 1); copy.splice(to, 0, item); return copy; };
    set(moved(calls)); setKeys(moved(keys));
    setAnnouncement(`${calls[from].name} is now call ${to + 1} of ${calls.length}.`);
  }
  function add(name: string) {
    const unnamed = calls.findIndex(call => !call.name.trim());
    if (name.trim() && unnamed >= 0) { set(calls.map((call, at) => at === unnamed ? { ...call, name: name.trim() } : call)); setAdded(""); return; }
    if (!name.trim() || calls.length >= L.MAX_EXPECTED_CALLS) return;
    set([...calls, { name: name.trim() }]); setKeys([...keys, next]); setNext(next + 1); setAdded("");
  }
  return <div className="space-y-4">
    <div className="check-form-grid">
      <label className="check-field"><span className="rp-field-label">Order</span><Select value={rule.order} onChange={event => onChange({ ...rule, order: event.target.value as CallsRule["order"] })}><option value="same">Same order</option><option value="any">Any order</option></Select></label>
      <label className="check-field"><span className="rp-field-label">Extra calls</span><Select value={rule.extra} onChange={event => onChange({ ...rule, extra: event.target.value as CallsRule["extra"] })}><option value="forbid">Not allowed</option><option value="allow">Allowed</option></Select></label>
    </div>
    {calls.some(call => call.args) && <p className="evaluation-hint">Select an argument to ignore it, for example a request ID that changes on every run.{calls.some(call => call.args && hasEntries(call.args.value)) && " A star stands for every entry of a list."}</p>}
    {!!calls.length && <ol className="check-calls" aria-label="Expected calls">{calls.map((call, index) =>
      <li key={keys[index]} data-dragged={dragged === index || undefined} onDragOver={event => { if (dragged !== null) event.preventDefault(); }}
        onDrop={event => { event.preventDefault(); if (dragged !== null) move(dragged, index); setDragged(null); }}>
        <div className="check-call-head">
          <span className="check-call-grip" draggable onDragStart={event => { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", call.name); setDragged(index); }} onDragEnd={() => setDragged(null)} aria-hidden="true"><GripVertical /></span>
          <span className="rp-num check-call-number">{index + 1}</span>
          <Input aria-label={`Tool of call ${index + 1}`} className="font-mono" value={call.name} placeholder="Tool name" maxLength={128} onChange={event => set(calls.map((item, at) => at === index ? { ...item, name: event.target.value } : item))} />
          <span className="check-call-tools">
            <Button type="button" variant="ghost" size="icon-sm" aria-label={`Move call ${index + 1} up`} disabled={index === 0} onClick={() => move(index, index - 1)}><ArrowUp aria-hidden="true" /></Button>
            <Button type="button" variant="ghost" size="icon-sm" aria-label={`Move call ${index + 1} down`} disabled={index === calls.length - 1} onClick={() => move(index, index + 1)}><ArrowDown aria-hidden="true" /></Button>
            <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove call ${index + 1}`} onClick={() => { set(calls.filter((_, at) => at !== index)); setKeys(keys.filter((_, at) => at !== index)); }}><X aria-hidden="true" /></Button>
          </span>
        </div>
        <CallArguments call={call} number={index + 1} onChange={changed => set(calls.map((item, at) => at === index ? changed : item))} />
      </li>)}</ol>}
    <p role="status" className="sr-only">{announcement}</p>
    {calls.length < L.MAX_EXPECTED_CALLS ? <div className="space-y-2">
      {!!facts.tools.length && <ul className="check-chips">{facts.tools.map(name => <li key={name}><button type="button" className="check-chip check-chip-add" onClick={() => add(name)}><Plus aria-hidden="true" /><code>{name}</code></button></li>)}</ul>}
      <div className="flex gap-2"><Input aria-label="Another call" value={added} maxLength={128} placeholder="Another call" {...another} onChange={event => setAdded(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); add(added); } }} />
        <Button type="button" variant="outline" disabled={!added.trim()} onClick={() => add(added)}>Add call</Button></div>
    </div> : <p className="evaluation-hint">A tool path holds up to {L.MAX_EXPECTED_CALLS} calls.</p>}
  </div>;
}

const hasEntries = (value: unknown) => fieldsOf(value, "together").some(({ path }) => path.split(".").includes(EVERY_ENTRY));
function CallArguments({ call, number, onChange }: { call: CallExpectation; number: number; onChange: (call: CallExpectation) => void }) {
  const { args } = call, mode: Mode = args?.match ?? "none", ignored = args?.ignore ?? [];
  const [kept, setKept] = useState(args), [text, setText] = useState<string | null>(null), [problem, setProblem] = useState("");
  const fields = args ? fieldsOf(args.value, "together").filter(field => !ignored.some(path => isInside(field.path, path))) : [], gone = ignored.filter(path => !fields.some(field => field.path === path));
  const setArgs = (next: NonNullable<CallExpectation["args"]>) => onChange({ ...call, args: { match: next.match, value: next.value, ...(next.ignore?.length ? { ignore: next.ignore } : {}) } });
  const toggle = (path: string) => setArgs({ ...args!, ignore: ignored.includes(path) ? ignored.filter(item => item !== path) : [...ignored, path] });
  return <div className="check-call-body">
    <label className="check-call-mode"><span className="rp-field-label">Compare</span>
      <Select aria-label={`Arguments of call ${number}`} value={mode} onChange={event => { const match = event.target.value as Mode; const known = args ?? kept;
        if (match === "none") { setKept(args); const { args: _dropped, ...rest } = call; onChange(rest); } else setArgs({ match, value: known ? known.value : {}, ignore: known?.ignore }); }}>
        <option value="exact">All arguments</option><option value="partial">These arguments</option><option value="none">The name only</option></Select></label>
    <label className="check-toggle"><input type="checkbox" checked={call.succeeded === true} aria-label={`Call ${number} must work`} onChange={event => { const { succeeded: _dropped, ...rest } = call; onChange(event.target.checked ? { ...rest, succeeded: true } : rest); }} />Must work. A call that ends in an error or returns one does not count.</label>
    {args && <>
      {fields.length + gone.length > 0 && <ul className="check-chips" aria-label={`Compared arguments of call ${number}`}>{[...fields, ...gone.map(path => ({ path, value: undefined }))].map(({ path, value }) => <li key={path}>
        <button type="button" className="check-chip check-argument" aria-pressed={!ignored.includes(path)} title={ignored.includes(path) ? "Ignored. Select to compare it." : "Compared. Select to ignore it."} onClick={() => toggle(path)}>
          <code>{path}</code>{value !== undefined && <span>{shownValue(value)}</span>}{ignored.includes(path) && <em>ignored</em>}</button></li>)}</ul>}
      {!fields.length && !problem && <p className="evaluation-hint">{mode === "exact" ? "Expects no arguments. Enter some below to change that." : "No arguments yet. Enter them below."}</p>}
      <details open={!fields.length && text === null ? true : undefined}><summary>Edit the values</summary>
        <label className="check-field"><span className="sr-only">Arguments of call {number} as JSON</span>
          <textarea className="check-textarea font-mono" rows={4} aria-invalid={!!problem} value={text ?? JSON.stringify(args.value, null, 2)} onChange={event => {
            setText(event.target.value);
            try { setArgs({ ...args, value: parseUniqueJsonEvidence(event.target.value) }); setProblem(""); }
            catch (error) { 
              // Saving is refused while this is wrong, so the check never differs from the text shown here.
              setArgs({ ...args, value: undefined });
              setProblem(error instanceof SyntaxError ? "This is not valid JSON." : error instanceof Error ? error.message : "This is not valid JSON.");
            }
          }} />
          {problem && <span className="check-problem">{problem}</span>}</label></details>
    </>}
  </div>;
}
