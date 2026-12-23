import { useId, useMemo, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "../../ui/button";
import { CheckPicker } from "../CheckPicker";
import { CheckSentence } from "../CheckSentence";
import { checkSentence, readCheck } from "../check-text";
import { runFacts } from "../run-facts";
import { newCheck, NO_ERRORS, NO_TOOLS, same, type ChecksDraft } from "./conversation-draft";

const NO_RUN = runFacts();

/** The checks of one turn as sentences. One at a time is open in its form. `where` tells equal buttons apart for a screen reader. */
export function ChecksEditor({ label, where, value, onChange, limit = 8, shared }: { label: string; where: string; value: ChecksDraft; onChange: (value: ChecksDraft) => void; limit?: number;
  /** What to say at the limit when other checks count towards it too. */
  shared?: string }) {
  const { checks, editing } = value, id = useId(), [picking, setPicking] = useState(false), picked = useRef(false), add = useRef<HTMLButtonElement>(null);
  const reads = useMemo(() => checks.map(check => readCheck(check.rule, check.saved)), [checks]);
  const quick = [NO_TOOLS, NO_ERRORS].filter(rule => !checks.some(check => same(check.rule, rule))), full = checks.length >= limit;
  return <div role="group" aria-labelledby={id} className="conversation-check-editor">
    <span id={id} className="rp-field-label">{label}</span>
    {checks.length > 0 && <ol className="check-list" aria-label={`Checks, ${where}`}>{checks.map((check, index) => <CheckSentence key={check.id} id={check.id} position={index + 1} rule={check.rule} read={reads[index]} snapshot={null} facts={NO_RUN}
      result={null} waiting={false} showProblem={false} editing={editing === check.id} onEdit={open => onChange({ checks, editing: open ? check.id : null })}
      onChange={rule => onChange({ checks: checks.map(item => item.id === check.id ? { ...item, rule } : item), editing })}
      onRemove={() => { onChange({ checks: checks.filter(item => item.id !== check.id), editing: editing === check.id ? null : editing }); requestAnimationFrame(() => add.current?.focus()); }} />)}</ol>}
    <div className="conversation-quick">
      {/* Add check is never disabled, because it takes the focus of the button that added the last one. */}
      {quick.map(rule => <Button key={rule.kind} size="sm" variant="outline" aria-label={`${checkSentence(rule)}, ${where}`} disabled={full} onClick={() => { onChange({ checks: [...checks, newCheck(rule)], editing }); requestAnimationFrame(() => add.current?.focus()); }}><Plus aria-hidden="true" />{checkSentence(rule)}</Button>)}
      <Button ref={add} size="sm" variant="outline" aria-label={`Add check, ${where}`} aria-disabled={full} onClick={() => { if (!full) setPicking(true); }}><Plus aria-hidden="true" />Add check</Button>
      {full && <span className="evaluation-meta">{shared ?? (checks.length > limit ? `With an expected reply, ${limit} other checks fit. Remove ${checks.length - limit} to save.` : `${limit} of ${limit} checks used. Remove one to add another.`)}</span>}
    </div>
    <CheckPicker open={picking} onOpenChange={setPicking} description="Choose what must be true." allows={option => option.id !== "judge"}
      onPick={option => { const check = newCheck(option.create(NO_RUN)); picked.current = true; setPicking(false); onChange({ checks: [...checks, check], editing: check.id }); }}
      onCloseAutoFocus={event => { event.preventDefault();
        // Most forms take focus themselves. A check without fields has nothing to focus.
        if (!picked.current || document.activeElement === document.body) add.current?.focus();
        picked.current = false; }} />
  </div>;
}
