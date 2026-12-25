import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, CircleHelp, Circle, X } from "lucide-react";
import { Link } from "react-router-dom";
import type { Rule, RuleResult, Snapshot, Status } from "../../../../src/evaluations/protocol";
import { Button } from "../ui/button";
import { checkSentence, expandRule, explainCheck, STATUS_WORDS, stepName, type CheckedRule } from "./check-text";
import { formFor } from "./rule-forms";
import type { RunFacts } from "./run-facts";

const ICONS = { pass: Check, fail: X, inconclusive: CircleHelp, waiting: Circle } as const;
/** An icon and a word, so the result never depends on colour. */
function StatusMark({ status, children }: { status: Status | "waiting"; children?: ReactNode }) {
  const Icon = ICONS[status];
  return <span className="check-status" data-status={status}><Icon aria-hidden="true" />{children ?? (status === "waiting" ? "Waiting" : STATUS_WORDS[status])}</span>;
}

/** Links to the steps that decided a result, by the name of the tool. */
function StepLinks({ snapshot, spanIds, newTab }: { snapshot: Snapshot; spanIds: readonly string[]; newTab?: boolean }) {
  const steps = spanIds.flatMap(id => { const name = stepName(snapshot, id); return name && name !== "Unavailable" ? [{ id, name, step: snapshot.tools.findIndex(tool => tool.spanId === id) + 1 }] : []; }).slice(0, 2);
  const repeated = steps.length === 2 && steps[0].name === steps[1].name;
  return <>{steps.map(({ id, name, step }) => <Link key={id} className="check-step-link" to={`/runs/${encodeURIComponent(snapshot.runId)}/span/${encodeURIComponent(id)}`} {...(newTab ? { target: "_blank", rel: "noreferrer" } : {})}>Open {name}{repeated && ` (step ${step})`}</Link>)}</>;
}

export function CheckSentence({ id, rule, read, result, waiting, snapshot, facts, editing, showProblem, onEdit, onChange, onRemove, disabled, position }: {
  id: string; rule: Rule; read: CheckedRule; result: RuleResult | null; waiting: boolean; snapshot: Snapshot | null; facts: RunFacts; editing: boolean; showProblem: boolean;
  onEdit: (open: boolean) => void; onChange: (rule: Rule) => void; onRemove: () => void; disabled?: boolean; position: number;
}) {
  const Form = formFor(rule), form = useRef<HTMLDivElement>(null), toggle = useRef<HTMLButtonElement>(null);
  const [problemShown, setProblemShown] = useState(false), [opened, setOpened] = useState(editing);
  if (editing && !opened) setOpened(true);
  const sentence = read.ok ? checkSentence(read.rule) : unfinished(rule);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (editing && !wasEditing.current) {
      const first = form.current?.querySelector<HTMLElement>("input:not([type=checkbox]), select, textarea, button");
      // A new check fills in its choices, so what is left to write comes first.
      const empty = first instanceof HTMLSelectElement ? [...form.current!.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input:not([type=checkbox]), textarea")].find(field => !field.value && !/\(optional\)/.test(field.labels?.[0]?.textContent ?? "")) : undefined;
      (empty ?? first)?.focus({ preventScroll: false });
    }
    if (!editing && wasEditing.current && document.activeElement === document.body) toggle.current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  const status = !read.ok ? null : waiting ? "waiting" as const : result?.status ?? null;
  const label = `Check ${position}`;
  return <li><div className="check-row" data-check={id} data-status={status ?? (read.ok ? "untested" : "unfinished")} aria-label={label} role="group">
    <div className="check-row-head">
      <button ref={toggle} type="button" className="check-row-toggle" aria-expanded={Form ? editing : undefined} disabled={disabled || !Form} title={Form ? editing ? "Close this check" : "Edit this check" : undefined} onClick={() => { if (editing) setProblemShown(true); onEdit(!editing); }}>
        <span className="check-row-sentence">{sentence}</span>
      </button>
      {status && (snapshot || status !== "waiting") && <StatusMark status={status} />}
      <Button type="button" variant="ghost" size="icon-sm" className="check-row-remove" disabled={disabled} aria-label={`Remove check ${position}: ${sentence}`} onClick={onRemove}><X aria-hidden="true" /></Button>
    </div>
    {read.ok && result && !waiting && <p className="check-row-reason">{rule.kind === "rubric" ? "A preview never asks a judge." : explainCheck(read.rule, result)} {snapshot && result.status !== "pass" && <StepLinks snapshot={snapshot} spanIds={result.spanIds} newTab />}</p>}
    {!read.ok && (showProblem || problemShown || !editing) && <p className="check-problem" role={showProblem ? "alert" : undefined}>{read.problem}</p>}
    {/* A closed form stays in place, so text that is not part of the check yet is still there and can stop a save. */}
    {opened && Form && <div ref={form} className="check-row-form" style={editing ? undefined : { display: "none" }}><Form rule={expandRule(rule)} onChange={onChange} facts={facts} />
      <Button type="button" variant="outline" size="sm" onClick={() => { setProblemShown(true); onEdit(false); toggle.current?.focus(); }}>Done</Button></div>}
  </div></li>;
}
/** What an incomplete check is about, without pretending to know the missing part. */
function unfinished(rule: Rule): string {
  switch (rule.kind) {
    case "output": case "value": return rule.kind === "value" && "tool" in rule.from ? rule.from.in === "toolArgument" ? "What a tool is given" : "What a tool returns" : rule.kind === "value" && rule.from.in === "responseJson" ? "A field in the response JSON" : "Response text";
    case "tools": return "Which tools are called";
    case "toolCount": return "How often a tool is called";
    case "calls": return "The tool path";
    case "shape": return "The shape of a JSON value";
    case "budget": case "limit": case "errors": return "A limit";
    case "reported": return "A check from your own code";
    case "rubric": return "A model judges the response";
    default: return "A check";
  }
}
