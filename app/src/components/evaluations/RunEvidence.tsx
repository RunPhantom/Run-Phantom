import { useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { evidenceLoss } from "../../../../src/evaluations/checks/tool-evidence";
import type { Rule, Snapshot, ToolArgumentEvidence, ToolResultEvidence } from "../../../../src/evaluations/protocol";
import { shownValue } from "./check-text";
import { fieldsOf, responseJson, type FieldValue } from "./run-facts";

const FEW = 6;
const isPlain = (value: unknown) => value === null || typeof value !== "object";

function Fields({ fields, label, make, onAdd }: { fields: FieldValue[]; label: string; make: (field: FieldValue) => Rule; onAdd: (rule: Rule) => void }) {
  const [all, setAll] = useState(false), shown = all ? fields : fields.slice(0, FEW);
  return <><ul className="evidence-fields" aria-label={label}>{shown.map(field => <li key={field.path}>
    <button type="button" title={`Add a check for ${field.path}`} aria-label={`Add a check: ${field.path} is ${shownValue(field.value)}`} onClick={() => onAdd(make(field))}><code>{field.path}</code><span>{shownValue(field.value)}</span><Plus aria-hidden="true" /></button></li>)}</ul>
  {fields.length > FEW && <button type="button" className="evidence-more" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show ${fields.length - FEW} more`}</button>}</>;
}
function Payload({ name, evidence, kind, onAdd }: { name: string; evidence: ToolArgumentEvidence | ToolResultEvidence | undefined; kind: "toolArgument" | "toolResult"; onAdd: (rule: Rule) => void }) {
  const what = kind === "toolArgument" ? "Input" : "Result", loss = evidenceLoss(evidence);
  if (loss) return evidence?.status === "missing" ? null : <p className="evidence-lost">{what}: the contents {loss}.</p>;
  const value = evidence!.value, fields = fieldsOf(value);
  const make = ({ path, value: found }: FieldValue): Rule => kind === "toolArgument" ? { kind: "toolArgument", name, path, equals: found, match: "all" } : { kind: "value", from: { in: "toolResult", tool: name, path, calls: "every" }, test: { is: "equals", value: found } };
  return <div className="evidence-payload"><span className="evidence-label">{what}</span>
    {fields.length ? <Fields fields={fields} label={`${what} of ${name}`} make={make} onAdd={onAdd} /> : isPlain(value) ? <p className="evidence-text">{typeof value === "string" ? value : shownValue(value)}</p> : <p className="evidence-lost">Empty</p>}</div>;
}

/** The run, compact and read-only. Selecting a tool, a field or some words of the response adds a check for it. */
export function RunEvidence({ snapshot, onAdd, disabled }: { snapshot: Snapshot; onAdd: (rule: Rule) => void; disabled?: boolean }) {
  const { tools, output, input } = snapshot, json = responseJson(snapshot), response = useRef<HTMLDivElement>(null), [selected, setSelected] = useState("");
  useEffect(() => {
    const read = () => {
      const selection = document.getSelection(), text = selection?.toString().trim() ?? "";
      const inside = !!selection?.rangeCount && !!response.current && response.current.contains(selection.anchorNode) && response.current.contains(selection.focusNode);
      setSelected(inside && text.length <= 4096 && !!output.value?.includes(text) ? text : "");
    };
    document.addEventListener("selectionchange", read);
    return () => document.removeEventListener("selectionchange", read);
  }, [output.value]);
  const seen = new Map<string, number>();
  return <fieldset disabled={disabled} className="evidence">
    <section aria-label="Captured input"><h4>User</h4><p className="evidence-text">{input === "" ? "(empty)" : input ?? "It is not clear what this run was asked."}</p></section>
    <section aria-label="Tool steps"><h4>Tool steps</h4>
      {!tools.length ? <p className="evidence-lost">{snapshot.toolsComplete ? "This run called no tools." : snapshot.modelCallMissing ? "No tool steps were recorded." : "Tool steps are missing or unreadable in this run."}</p>
        : <ol className="evidence-steps">{tools.map((tool, index) => {
          const key = tool.arguments?.status === "available" ? JSON.stringify([tool.name, tool.arguments.value]) : null, first = key === null ? undefined : seen.get(key);
          if (key !== null && first === undefined) seen.set(key, index + 1);
          return <li key={tool.spanId} data-failed={tool.error || undefined}><div className="evidence-step-head"><span className="rp-num">{index + 1}</span>
            {tool.name === "Unavailable" ? <span className="evidence-lost">Unreadable tool name</span> : <button type="button" className="evidence-tool" title="Add a check that this tool is called" aria-label={`Add a check: ${tool.name} is called`} onClick={() => onAdd({ kind: "tools", operation: "required", names: [tool.name] })}><code>{tool.name}</code><Plus aria-hidden="true" /></button>}
            {tool.error && <span className="evidence-flag" data-tone="danger">failed</span>}{first !== undefined && <span className="evidence-flag">same input as step {first}</span>}</div>
            {tool.name !== "Unavailable" && <><Payload name={tool.name} evidence={tool.arguments} kind="toolArgument" onAdd={onAdd} /><Payload name={tool.name} evidence={tool.result} kind="toolResult" onAdd={onAdd} /></>}</li>;
        })}</ol>}
      {!snapshot.toolsComplete && <p className="evidence-lost">Some tool steps may be missing. A check cannot decide anything about a tool that may have run unseen.</p>}
    </section>
    <section aria-label="Response"><h4>Response</h4>
      {output.value === null ? <p className="evidence-lost">It is not clear what this run answered.</p> : json
        ? <><Fields fields={fieldsOf(json.value)} label="Fields of the response" make={({ path, value }) => json.inText ? { kind: "value", from: { in: "responseJson", path, inText: true }, test: { is: "equals", value } } : { kind: "jsonPath", path, equals: value }} onAdd={onAdd} /><details><summary>Show the raw response</summary><div ref={response} className="evidence-text">{output.value}</div></details></>
        : <div ref={response} className="evidence-text evidence-response">{output.value === "" ? "(empty)" : output.value}</div>}
      {!!output.value && <button type="button" className="evidence-select" disabled={!selected} onMouseDown={event => event.preventDefault()} onClick={() => { onAdd({ kind: "output", operation: "contains", value: selected }); document.getSelection()?.removeAllRanges(); }}>
        <Plus aria-hidden="true" />{selected ? `Response contains ${shownValue(selected)}` : "Select words above to check for them"}</button>}
      {!output.complete && output.value !== null && <p className="evidence-lost">This response may be incomplete, so checks on it cannot decide anything.</p>}
    </section>
    {!!snapshot.reportedChecks?.items.length && <section aria-label="Reported by your code"><h4>Reported by your code</h4><ul className="evidence-fields">{snapshot.reportedChecks.items.map((item, index) => <li key={index}>
      <button type="button" aria-label={`Add a check: ${item.name} passes`} onClick={() => onAdd({ kind: "reported", name: item.name })}><code>{item.name}</code><span>{item.result}</span><Plus aria-hidden="true" /></button></li>)}</ul></section>}
  </fieldset>;
}
