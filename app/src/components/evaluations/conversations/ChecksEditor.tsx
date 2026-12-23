import { useCallback, useId, useRef, useState } from "react";
import type { Rule } from "../../../../../src/evaluations/protocol";
import { useReturnFocus } from "../../../hooks/use-return-focus";
import { Plus, X } from "lucide-react";
import { Button } from "../../ui/button";
import { CheckPicker } from "../CheckPicker";
import { expandRule } from "../check-text";
import { formFor } from "../rule-forms";
import { UnfinishedText } from "../rule-forms/form";
import { runFacts } from "../run-facts";
import { checkSentence, finishChecks, NO_ERRORS, NO_TOOLS, same, type ChecksDraft } from "./conversation-draft";

const NO_FACTS = runFacts();
/** A short list of sentences. One check at a time is open in the form. */
export function ChecksEditor({ label, where, value, onChange, limit = 8 }: { label: string; /** Tells equal buttons apart for a screen reader. */ where: string; value: ChecksDraft; onChange: (value: ChecksDraft) => void; limit?: number }) {
  const { checks, editing } = value, id = useId();
  const [error, setError] = useState(""), group = useRef<HTMLDivElement>(null), add = useRef<HTMLButtonElement>(null);
  const [picking, setPicking] = useState(false), picked = useRef(false), focus = useReturnFocus(), loose = useRef(new Set<string>()), latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  const reportUnfinished = useCallback((field: string, on: boolean) => {
    if (on) loose.current.add(field); else loose.current.delete(field);
    const { value: now, onChange: tell } = latest.current;
    if (now.editing && !!now.editing.unfinished !== loose.current.size > 0) tell({ ...now, editing: { ...now.editing, unfinished: loose.current.size > 0 } });
  }, []);
  const change = (next: Partial<ChecksDraft>) => { setError(""); onChange({ ...value, ...next }); };
  const focusForm = () => requestAnimationFrame(() => group.current?.querySelector<HTMLElement>(".conversation-check-form :is(input:not([type=checkbox]), select, textarea, button)")?.focus());
  function open(index: number | null, chosen?: Rule) {
    try {
      const done = finishChecks(value), draft = chosen ?? done[index!];
      loose.current.clear();
      // A check without a form, such as valid JSON, is finished when it is chosen.
      if (index === null && !formFor(draft)) { onChange({ checks: [...done, draft], editing: null }); requestAnimationFrame(() => add.current?.focus()); }
      else { onChange({ checks: done, editing: { index, draft } }); focusForm(); }
      setError("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Finish the open check first."); }
  }
  function finish() {
    try { change({ checks: finishChecks(value), editing: null }); requestAnimationFrame(() => add.current?.focus()); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "This check is incomplete."); }
  }
  const quick = [{ rule: NO_TOOLS, label: "No tool runs" }, { rule: NO_ERRORS, label: "No step fails" }].filter(item => !checks.some(rule => same(rule, item.rule)));
  const full = checks.length >= limit, Form = editing && formFor(editing.draft);
  return <div ref={group} role="group" aria-labelledby={id} className="conversation-check-editor">
    <span id={id} className="rp-field-label">{label}</span>
    {checks.length > 0 && <ul>
      {checks.map((rule, index) => editing?.index === index ? null : <li key={index}>
        <button type="button" className="conversation-sentence" disabled={!formFor(rule)} onClick={() => open(index)} aria-label={`Edit check: ${checkSentence(rule)}`}>{checkSentence(rule)}</button>
        <Button variant="ghost" size="icon-sm" aria-label={`Remove check: ${checkSentence(rule)}`} onClick={() => {
          change({ checks: checks.filter((_, position) => position !== index), editing: editing?.index != null && editing.index > index ? { ...editing, index: editing.index - 1 } : editing });
          requestAnimationFrame(() => add.current?.focus());
        }}><X aria-hidden="true" /></Button>
      </li>)}
    </ul>}
    {editing && <div className="conversation-check-form">
      <UnfinishedText.Provider value={reportUnfinished}>{Form && <Form key={editing.index ?? "new"} rule={expandRule(editing.draft)} facts={NO_FACTS} onChange={draft => change({ editing: { ...editing, draft } })} />}</UnfinishedText.Provider>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={finish}>Done</Button>
        <Button size="sm" variant="ghost" onClick={() => { change({ editing: null }); requestAnimationFrame(() => add.current?.focus()); }}>Cancel</Button>
      </div>
    </div>}
    {error && <p role="alert" className="conversation-problem">{error}</p>}
    <div className="conversation-quick">
      {quick.map(item => <Button key={item.label} size="sm" variant="outline" aria-label={`${item.label}, ${where}`} disabled={full} onClick={() => { change({ checks: [...checks, item.rule] }); requestAnimationFrame(() => (add.current ?? group.current?.querySelector<HTMLElement>("button"))?.focus()); }}><Plus aria-hidden="true" />{item.label}</Button>)}
      {!editing && <Button ref={add} size="sm" variant="outline" aria-label={`Add check, ${where}`} disabled={full} onClick={() => { picked.current = false; focus.remember(); setPicking(true); }}><Plus aria-hidden="true" />Add check</Button>}
      {full && <span className="evaluation-meta">{limit} of {limit} checks used. Remove one to add another.</span>}
    </div>
    <CheckPicker open={picking} onOpenChange={setPicking} without={["judge"]} description="Choose what must be true for this conversation to pass." onPick={option => { picked.current = true; setPicking(false); open(null, option.create(NO_FACTS)); }}
      onCloseAutoFocus={event => { if (picked.current) event.preventDefault(); else focus.onCloseAutoFocus(event); }} />
  </div>;
}
