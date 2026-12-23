import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import type { GradedCheck } from "../../../../src/evaluations/fix-loop-protocol";
import { EVALUATION_LIMITS as L, type Rule, type RuleResult } from "../../../../src/evaluations/protocol";
import { suggestChecks } from "../../../../src/evaluations/suggest-checks";
import { evaluationsApi } from "../../api/evaluations";
import { CheckPicker } from "../evaluations/CheckPicker";
import { CheckSentence } from "../evaluations/CheckSentence";
import { checkSentence, readCheck, type CheckedRule } from "../evaluations/check-text";
import { UnfinishedText } from "../evaluations/rule-forms/form";
import { runFacts } from "../evaluations/run-facts";
import { Button } from "../ui/button";
import { write, type Written } from "./draft";
import "../evaluations/styles";

/** `graded` is what the daemon says about each complete check, in order, or null while it is being asked. */
interface Props { runId: string; checks: Written[]; reads: CheckedRule[]; graded: readonly GradedCheck[] | null; onChange: (change: (list: Written[]) => Written[]) => void; onSuggested: (rules: Rule[]) => void; suggested: boolean; onUnfinished: (unfinished: boolean) => void }

/** The same checks and the same words as the case editor, so nobody has to learn a second way to say what must pass. */
export function OwnChecks({ runId, checks, reads, graded, onChange, onSuggested, suggested, onUnfinished }: Props) {
  const snapshot = useQuery({ queryKey: ["fix-loop", "snapshot", runId], queryFn: ({ signal }) => evaluationsApi.snapshot(runId, undefined, signal), retry: false }), run = snapshot.data ?? null;
  const facts = useMemo(() => runFacts(run), [run]), suggestions = useMemo(() => run ? suggestChecks(run) : [], [run]);
  const [editing, setEditing] = useState<string | null>(null), [picking, setPicking] = useState(false), [loose, setLoose] = useState<ReadonlySet<string>>(new Set());
  const adder = useRef<HTMLButtonElement>(null), picked = useRef(false), full = checks.length >= L.MAX_RULES;
  // What went wrong is filled in once, and never over something that the person wrote or removed.
  useEffect(() => { if (!suggested && run) onSuggested(suggestions.filter(item => item.selected).slice(0, L.MAX_RULES).map(item => item.rule)); }, [suggested, run, suggestions, onSuggested]);
  const report = useCallback((id: string, unfinished: boolean) => setLoose(known => { if (known.has(id) === unfinished) return known; const next = new Set(known); if (unfinished) next.add(id); else next.delete(id); return next; }), []);
  useEffect(() => { onUnfinished(loose.size > 0); }, [loose, onUnfinished]);
  const add = (rule: Rule, edit: boolean) => { const check = write(rule); onChange(list => [...list, check]); setEditing(edit ? check.id : null); };
  const offered = suggestions.filter(item => !reads.some(read => read.ok && JSON.stringify(read.rule) === JSON.stringify(item.rule))).slice(0, 3);
  const complete = reads.flatMap((read, index) => read.ok ? [index] : []);
  const resultOf = (index: number): RuleResult | null => { const check = graded?.[complete.indexOf(index)]; return check && !check.judge && reads[index].ok ? { ...check, source: "code", evaluatorVersion: "", score: null, redacted: false, truncated: false } : null; };
  return <UnfinishedText.Provider value={report}><div className="evaluation-workspace mt-3 !p-0 [@media(pointer:coarse)]:[&_.check-row-remove]:!size-11 [@media(pointer:coarse)]:[&_.check-row-toggle]:!min-h-11"><div className="space-y-3">
    {!suggested && !snapshot.isError ? <p role="status" className="text-[13px] text-rp-ink-muted">Looking for what went wrong in this run…</p>
      : !checks.length && <p className="text-[13px] leading-5 text-rp-ink-soft">Say what a good run does. A run that ends without an error does not prove a fix.</p>}
    {checks.length > 0 && <ol className="check-list">{checks.map((check, index) => <CheckSentence key={check.id} id={check.id} position={index + 1} rule={check.rule} read={reads[index]} snapshot={run} facts={facts}
      result={resultOf(index)} waiting={reads[index].ok && !graded} editing={editing === check.id} showProblem={false} onEdit={open => setEditing(open ? check.id : null)}
      onChange={rule => onChange(list => list.map(item => item.id === check.id ? { ...item, rule } : item))}
      onRemove={() => { onChange(list => list.filter(item => item.id !== check.id)); requestAnimationFrame(() => adder.current?.focus()); }} />)}</ol>}
    <Button ref={adder} type="button" variant="secondary" size="sm" disabled={full} onClick={() => { picked.current = false; setPicking(true); }} className="[@media(pointer:coarse)]:min-h-11"><Plus aria-hidden="true" />Add check</Button>
    {full && <p className="text-xs text-rp-ink-muted">{L.MAX_RULES} of {L.MAX_RULES} used. Remove one to add another.</p>}
    {!full && offered.length > 0 && <section aria-label="Suggested checks" className="check-suggestions"><h4>Suggested</h4>
      <ul>{offered.map(item => <li key={JSON.stringify(item.rule)}><button type="button" onClick={() => add(item.rule, false)} className="!flex w-full !gap-2.5 rounded-sm !px-2 !py-1.5 !text-left [@media(pointer:coarse)]:min-h-11"><Plus aria-hidden="true" /><span><strong>{checkSentence(item.rule)}</strong><small>{item.why}</small></span></button></li>)}</ul></section>}
    <CheckPicker open={picking} onOpenChange={setPicking} onPick={option => { picked.current = true; setPicking(false); add(option.create(facts), true); }} onCloseAutoFocus={event => { event.preventDefault(); if (!picked.current) adder.current?.focus(); }} />
  </div></div></UnfinishedText.Provider>;
}
