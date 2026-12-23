import { useId, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { Button } from "../../ui/button";
import { emptyRule, RuleEditor, ruleDraft } from "../RuleEditor";
import { checkSentence, finishChecks, NO_ERRORS, NO_TOOLS, same, type ChecksDraft } from "./conversation-draft";

/** A short list of sentences. One check at a time is open in the form. */
export function ChecksEditor({ label, where, value, onChange, limit = 8 }: { label: string; /** Tells equal buttons apart for a screen reader. */ where: string; value: ChecksDraft; onChange: (value: ChecksDraft) => void; limit?: number }) {
  const { checks, editing } = value, id = useId();
  const [error, setError] = useState(""), group = useRef<HTMLDivElement>(null), add = useRef<HTMLButtonElement>(null);
  const change = (next: Partial<ChecksDraft>) => { setError(""); onChange({ ...value, ...next }); };
  const focusForm = () => requestAnimationFrame(() => group.current?.querySelector<HTMLElement>("fieldset select")?.focus());
  function open(index: number | null) {
    try {
      const done = finishChecks(value);
      onChange({ checks: done, editing: { index, draft: index === null ? emptyRule() : ruleDraft(done[index]) } });
      setError(""); focusForm();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Finish the open check first."); }
  }
  function finish() {
    try { change({ checks: finishChecks(value), editing: null }); requestAnimationFrame(() => add.current?.focus()); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "This check is incomplete."); }
  }
  const quick = [{ rule: NO_TOOLS, label: "No tool runs" }, { rule: NO_ERRORS, label: "No step fails" }].filter(item => !checks.some(rule => same(rule, item.rule)));
  const full = checks.length >= limit;
  return <div ref={group} role="group" aria-labelledby={id} className="conversation-check-editor">
    <span id={id} className="rp-field-label">{label}</span>
    {checks.length > 0 && <ul>
      {checks.map((rule, index) => editing?.index === index ? null : <li key={index}>
        <button type="button" className="conversation-sentence" onClick={() => open(index)} aria-label={`Edit check: ${checkSentence(rule)}`}>{checkSentence(rule)}</button>
        <Button variant="ghost" size="icon-sm" aria-label={`Remove check: ${checkSentence(rule)}`} onClick={() => {
          change({ checks: checks.filter((_, position) => position !== index), editing: editing?.index != null && editing.index > index ? { ...editing, index: editing.index - 1 } : editing });
          requestAnimationFrame(() => add.current?.focus());
        }}><X aria-hidden="true" /></Button>
      </li>)}
    </ul>}
    {editing && <div className="conversation-check-form">
      <RuleEditor index={editing.index ?? checks.length} draft={editing.draft} onChange={draft => change({ editing: { ...editing, draft } })} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={finish}>Done</Button>
        <Button size="sm" variant="ghost" onClick={() => { change({ editing: null }); requestAnimationFrame(() => add.current?.focus()); }}>Cancel</Button>
      </div>
    </div>}
    {error && <p role="alert" className="conversation-problem">{error}</p>}
    <div className="conversation-quick">
      {quick.map(item => <Button key={item.label} size="sm" variant="outline" aria-label={`${item.label}, ${where}`} disabled={full} onClick={() => { change({ checks: [...checks, item.rule] }); requestAnimationFrame(() => (add.current ?? group.current?.querySelector<HTMLElement>("button"))?.focus()); }}><Plus aria-hidden="true" />{item.label}</Button>)}
      {!editing && <Button ref={add} size="sm" variant="outline" aria-label={`Add check, ${where}`} disabled={full} onClick={() => open(null)}><Plus aria-hidden="true" />Add check</Button>}
      {full && <span className="evaluation-meta">{limit} of {limit} checks used. Remove one to add another.</span>}
    </div>
  </div>;
}
