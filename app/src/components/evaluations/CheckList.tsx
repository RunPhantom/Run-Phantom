import { useCallback, useImperativeHandle, useRef, useState, type Ref } from "react";
import { Plus } from "lucide-react";
import { EVALUATION_LIMITS as L, type Rule } from "../../../../src/evaluations/protocol";
import { useReturnFocus } from "../../hooks/use-return-focus";
import { Button } from "../ui/button";
import { CheckPicker } from "./CheckPicker";
import { CheckSentence } from "./CheckSentence";
import { readCheck } from "./check-text";
import { UnfinishedText } from "./rule-forms/form";
import { runFacts } from "./run-facts";
import "./styles";

/** `saved` is the check as it was opened. */
export interface EditedCheck { id: string; rule: Rule; saved?: Rule }
let added = 0;
export const newCheck = (rule: Rule, saved?: Rule): EditedCheck => ({ id: `check-${added++}`, rule, ...(saved ? { saved } : {}) });
export const savedChecks = (rules: readonly Rule[]): EditedCheck[] => rules.map(rule => newCheck(rule, rule));
/** The finished rules. Throws with what is missing. */
export function readChecks(checks: readonly EditedCheck[]): Rule[] {
  return checks.map(({ rule, saved }, index) => {
    const read = readCheck(rule, saved);
    if (!read.ok) throw new Error(checks.length > 1 ? `Check ${index + 1}: ${read.problem}` : read.problem);
    return read.rule;
  });
}
export interface CheckListHandle {
  /** Like `readChecks`, but also refuses text in a field that is not part of a check yet, and opens the check to correct. */
  read(): Rule[];
}
const NO_FACTS = runFacts();

/** The checks of anything that is not a case, written with the same picker and forms as a case. */
export function CheckList({ checks, onChange, onUnfinished, judge = true, limit = L.MAX_RULES, description, disabled, ref }: {
  checks: readonly EditedCheck[]; onChange: (checks: EditedCheck[]) => void; judge?: boolean; limit?: number; description?: string; disabled?: boolean; ref?: Ref<CheckListHandle>;
  /** Told whether a field holds text that is not part of its check yet. */
  onUnfinished?: (unfinished: boolean) => void;
}) {
  const [editing, setEditing] = useState<string | null>(() => checks.find(check => !readCheck(check.rule, check.saved).ok)?.id ?? null), [picking, setPicking] = useState(false), [asked, setAsked] = useState(false);
  const root = useRef<HTMLDivElement>(null), picked = useRef(false), focus = useReturnFocus(), open = useRef(new Set<string>()), full = checks.length >= limit;
  const reportUnfinished = useCallback((id: string, on: boolean) => { if (on) open.current.add(id); else open.current.delete(id); onUnfinished?.(open.current.size > 0); }, [onUnfinished]);
  useImperativeHandle(ref, () => ({
    read() {
      setAsked(true);
      const loose = root.current?.querySelector<HTMLElement>("[data-unfinished]"), owner = loose?.closest<HTMLElement>("[data-check]")?.dataset.check;
      if (loose && owner) { setEditing(owner); throw new Error(loose.dataset.unfinished); }
      const wrong = checks.find(check => !readCheck(check.rule, check.saved).ok);
      if (wrong) setEditing(wrong.id);
      if (!checks.length) throw new Error("Add at least one check.");
      return readChecks(checks);
    },
  }), [checks]);
  return <UnfinishedText.Provider value={reportUnfinished}><div ref={root} className="evaluation-workspace check-list-editor">
    {checks.length > 0 && <ol className="check-list">{checks.map((check, index) => <CheckSentence key={check.id} id={check.id} position={index + 1} rule={check.rule} read={readCheck(check.rule, check.saved)} result={null} waiting={false} snapshot={null} facts={NO_FACTS}
      disabled={disabled} editing={editing === check.id} showProblem={asked} onEdit={on => setEditing(on ? check.id : null)} onChange={rule => onChange(checks.map(item => item.id === check.id ? { ...item, rule } : item))}
      onRemove={() => { onChange(checks.filter(item => item.id !== check.id)); requestAnimationFrame(() => root.current?.querySelector<HTMLElement>("[data-add-check]")?.focus()); }} />)}</ol>}
    <Button type="button" variant="outline" size="sm" data-add-check disabled={full || disabled} onClick={() => { picked.current = false; focus.remember(); setPicking(true); }}><Plus aria-hidden="true" />Add check</Button>
    {full && <p className="evaluation-hint">{limit} of {limit} used. Remove one to add another.</p>}
    <CheckPicker open={picking} onOpenChange={setPicking} judge={judge} description={description} onPick={option => {
      picked.current = true; setPicking(false);
      const check = newCheck(option.create(NO_FACTS));
      onChange([...checks, check]); setEditing(check.id);
    }} onCloseAutoFocus={event => { if (picked.current) event.preventDefault(); else focus.onCloseAutoFocus(event); }} />
  </div></UnfinishedText.Provider>;
}
