import { useId, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { CONVERSATION_LIMITS, PREVIOUS_REPLY } from "../../../../../src/evaluations/conversation-protocol";
import type { ScenarioV2 } from "../../../api/evaluations-e";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/confirm-dialog";
import { Field, Input, Textarea } from "../../ui/input";
import { SegmentedControl } from "../../ui/tabs";
import { ChecksEditor } from "./ChecksEditor";
import { TooLong } from "./TooLong";
import { checkSentence } from "../check-text";
import { newTurn, NO_ERRORS, same, type ConversationDraft, type ReplyMode, type TurnDraft } from "./conversation-draft";

const MODES = [{ value: "contains", label: "Contains" }, { value: "equals", label: "Exact" }, { value: "none", label: "Not checked" }] as const;

export function ScriptEditor({ draft, onChange }: { draft: ConversationDraft; onChange: (draft: ConversationDraft) => void }) {
  const id = useId(), list = useRef<HTMLOListElement>(null), { turns } = draft;
  const focusTurn = (index: number, selector = "textarea") => requestAnimationFrame(() => list.current?.children[index]?.querySelector<HTMLElement>(selector)?.focus());
  const set = (next: TurnDraft[]) => onChange({ ...draft, turns: next });
  function move(from: number, to: number) {
    const next = [...turns]; next.splice(to, 0, ...next.splice(from, 1)); set(next); focusTurn(to, "[data-turn-heading]");
  }
  const [removing, setRemoving] = useState<TurnDraft | null>(null);
  const isEmpty = (turn: TurnDraft) => !turn.user.trim() && !turn.reply.trim() && same(turn.checks.map(check => check.rule), [NO_ERRORS]);
  function remove(turn: TurnDraft) { set(turns.filter(item => item.id !== turn.id)); focusTurn(Math.max(0, turns.indexOf(turn) - 1), "[data-turn-heading]"); }
  const full = turns.length >= CONVERSATION_LIMITS.TURNS;
  return <div className="conversation-script">
    <Field label="Name" htmlFor={`${id}-name`}><Input id={`${id}-name`} maxLength={128} autoComplete="off" placeholder="Refund needs a confirmation" value={draft.name} onChange={event => onChange({ ...draft, name: event.target.value })} /></Field>
    <ol ref={list} aria-label="Script">
      {turns.map((turn, index) => <TurnEditor key={turn.id} turn={turn} index={index} count={turns.length}
        onChange={next => set(turns.map(item => item.id === turn.id ? next : item))}
        onMove={to => move(index, to)}
        onRemove={() => { if (isEmpty(turn)) remove(turn); else setRemoving(turn); }} />)}
    </ol>
    <div className="flex flex-wrap items-center gap-3">
      <Button variant="outline" disabled={full} onClick={() => { set([...turns, newTurn("", [NO_ERRORS])]); focusTurn(turns.length); }}><Plus aria-hidden="true" />Add turn</Button>
      <span className="evaluation-meta">{full ? `${turns.length} turns, the most a conversation can have` : `${turns.length} of ${CONVERSATION_LIMITS.TURNS} turns`}</span>
    </div>
    <ConfirmDialog open={!!removing} title={`Delete turn ${removing ? turns.indexOf(removing) + 1 : ""}?`} description="What the user says in it and its checks go with it." confirmLabel="Delete turn"
      onOpenChange={open => { if (!open) setRemoving(null); }} onConfirm={() => { if (removing) remove(removing); }} />
  </div>;
}

function TurnEditor({ turn, index, count, onChange, onMove, onRemove }: { turn: TurnDraft; index: number; count: number; onChange: (turn: TurnDraft) => void; onMove: (to: number) => void; onRemove: () => void }) {
  const id = useId(), user = useRef<HTMLTextAreaElement>(null), n = index + 1, placed = useRef(false);
  function insertReply() {
    // A field that never had the cursor reports its start or its end, depending on the browser.
    const field = user.current, at = placed.current ? field!.selectionStart : turn.user.length, before = turn.user.slice(0, at) + (!placed.current && /\S$/.test(turn.user) ? " " : ""), end = before.length + PREVIOUS_REPLY.length;
    onChange({ ...turn, user: before + PREVIOUS_REPLY + turn.user.slice(at) });
    requestAnimationFrame(() => { field?.focus(); field?.setSelectionRange(end, end); });
  }
  return <li data-turn={index}>
    <div className="conversation-turn-head"><h3 data-turn-heading tabIndex={-1}>Turn {n}</h3>
      {count > 1 && <span className="conversation-turn-actions">
        <Button variant="ghost" size="icon-sm" aria-label={`Move turn ${n} up`} disabled={index === 0} onClick={() => onMove(index - 1)}><ArrowUp aria-hidden="true" /></Button>
        <Button variant="ghost" size="icon-sm" aria-label={`Move turn ${n} down`} disabled={index === count - 1} onClick={() => onMove(index + 1)}><ArrowDown aria-hidden="true" /></Button>
        <Button variant="ghost" size="icon-sm" aria-label={`Delete turn ${n}`} onClick={onRemove}><Trash2 aria-hidden="true" /></Button>
      </span>}
    </div>
    <Field label="User says" htmlFor={`${id}-user`}>
      <Textarea ref={user} id={`${id}-user`} aria-label={`User says, turn ${n}`} rows={2} value={turn.user} onFocus={() => { placed.current = true; }} onChange={event => onChange({ ...turn, user: event.target.value })} />
      <TooLong text={turn.user} max={CONVERSATION_LIMITS.TEXT} />
    </Field>
    {index > 0 && !turn.user.includes(PREVIOUS_REPLY) && <Button variant="link" size="sm" className="conversation-insert" onClick={insertReply}>Insert the agent's previous reply</Button>}
    <div className="grid gap-2">
      <span className="rp-field-label" id={`${id}-mode`}>Expected reply</span>
      <SegmentedControl<ReplyMode> size="sm" label={`Expected reply of turn ${n}`} options={MODES} value={turn.mode} onChange={mode => onChange({ ...turn, mode })} />
      {turn.mode !== "none" && <Textarea rows={2} aria-label={turn.mode === "equals" ? `Exact reply of turn ${n}` : `Text in the reply of turn ${n}`}
        placeholder={turn.mode === "equals" ? "The whole reply, word for word" : "Text that must appear in the reply"} value={turn.reply} onChange={event => onChange({ ...turn, reply: event.target.value })} />}
      {turn.mode !== "none" && <TooLong text={turn.reply} max={CONVERSATION_LIMITS.TEXT} />}
      {turn.mode === "none" && !!turn.reply.trim() && <p role="status" className="evaluation-meta">Saving removes the reply you wrote, because it is not checked.</p>}
    </div>
    <ChecksEditor label="Other checks" where={`turn ${n}`} value={turn} limit={turn.mode === "none" ? 8 : 7} onChange={checks => onChange({ ...turn, ...checks })} />
  </li>;
}

/** An older revision, which can be read and played but not changed. */
export function ScriptView({ scenario }: { scenario: ScenarioV2 }) {
  return <ol className="conversation-turns" aria-label="Script">
    {scenario.turns.map((turn, index) => <li key={index}>
      <div className="conversation-turn-head"><h3>Turn {index + 1}</h3></div>
      <div className="conversation-message" data-from="user"><span>User</span><p>{turn.user}</p></div>
      {turn.rules.length ? <ul className="conversation-check-list">{turn.rules.map((rule, position) => <li key={position}>{checkSentence(rule)}</li>)}</ul> : <p className="evaluation-meta">Not checked</p>}
    </li>)}
  </ol>;
}
