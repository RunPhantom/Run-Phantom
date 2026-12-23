import { useImperativeHandle, useRef, useState, type Ref } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { evaluationsApi, type Rule } from "../../api/evaluations";
import { listRunsPage } from "../../api/runs";
import { EVALUATION_LIMITS as L } from "../../../../src/evaluations/protocol";
import { Button } from "../ui/button";
import { useReturnFocus } from "../ui/confirm-dialog";
import { CheckPicker } from "./CheckPicker";
import { CheckSentence } from "./CheckSentence";
import { checkSentence, readCheck } from "./check-text";
import { LIVE_KEY } from "./live-model";
import { runFacts } from "./run-facts";

interface Item { id: string; rule: Rule; saved?: Rule }
export interface LiveCheckRulesHandle {
  /** The finished checks. Throws with what is missing, and opens the check that it is about. */
  read(): Rule[];
}
/** A live check runs on every run, so a model never decides one. */
const NO_MODEL = ["judge"];

/** What must be true for a run to pass. Tools and fields of the agent's latest run are offered, so nobody has to remember names. */
export function LiveCheckRules({ initial, agent, disabled, onChange, ref }: { initial: readonly Rule[]; agent: string; disabled: boolean; onChange: () => void; ref: Ref<LiveCheckRulesHandle> }) {
  const [items, setItems] = useState<Item[]>(() => initial.length ? initial.map((rule, index) => ({ id: `saved-${index}`, rule, saved: rule })) : [{ id: "first", rule: { kind: "errors", max: 0 } }]);
  const [editing, setEditing] = useState<string | null>(null), [picking, setPicking] = useState(false), [asked, setAsked] = useState(false), [announcement, setAnnouncement] = useState("");
  const root = useRef<HTMLDivElement>(null), addButton = useRef<HTMLButtonElement>(null), next = useRef(0), picked = useRef(false);
  const focus = useReturnFocus(() => addButton.current);
  const latest = useQuery({ queryKey: [...LIVE_KEY, "latest-run", agent], staleTime: 60_000, queryFn: async ({ signal }) => {
    const [run] = (await listRunsPage({ limit: "1", ...(agent ? { agent } : {}) }, signal)).runs;
    return run ? evaluationsApi.snapshot(run.id, undefined, signal) : null;
  } });
  const facts = { ...runFacts(latest.data), snapshot: null }, reads = items.map(item => readCheck(item.rule, item.saved)), full = items.length >= L.MAX_RULES;
  const update = (list: Item[]) => { setItems(list); onChange(); };
  useImperativeHandle(ref, () => ({
    read() {
      setAsked(true);
      const stop = (id: string, message: string): never => { setEditing(id); throw new Error(message); };
      if (!items.length) throw new Error("Add at least one check.");
      const loose = root.current?.querySelector<HTMLElement>("[data-unfinished]"), owner = loose?.closest<HTMLElement>("[data-check]")?.dataset.check;
      if (loose && owner) { requestAnimationFrame(() => loose.focus()); stop(owner, loose.dataset.unfinished!); }
      return reads.map((read, index) => read.ok ? read.rule : stop(items[index].id, `Finish check ${index + 1} or remove it.`));
    },
  }), [items, reads]);
  return <div ref={root} className="live-rules">
    {!items.length && <p className="check-empty">Add at least one check.</p>}
    {!!items.length && <ol className="check-list">{items.map((item, index) => <CheckSentence key={item.id} id={item.id} position={index + 1} rule={item.rule} read={reads[index]} result={null} waiting={false} snapshot={null} facts={facts} disabled={disabled}
      editing={editing === item.id} showProblem={asked} onEdit={open => setEditing(open ? item.id : null)} onChange={rule => update(items.map(other => other.id === item.id ? { ...other, rule } : other))}
      onRemove={() => { update(items.filter(other => other.id !== item.id)); setAnnouncement("Check removed."); requestAnimationFrame(() => addButton.current?.focus()); }} />)}</ol>}
    <Button ref={addButton} type="button" variant="outline" size="sm" disabled={disabled || full} onClick={() => { picked.current = false; focus.capture(); setPicking(true); }}><Plus aria-hidden="true" />Add a check</Button>
    {full && <p className="evaluation-hint">{L.MAX_RULES} of {L.MAX_RULES} used. Remove one to add another.</p>}
    <p role="status" className="sr-only">{announcement}</p>
    <CheckPicker open={picking} onOpenChange={setPicking} without={NO_MODEL} description="Choose what must be true for a run to pass." onPick={option => {
      const rule = option.create(facts), read = readCheck(rule), id = `added-${next.current++}`;
      picked.current = true;
      setPicking(false);
      update([...items, { id, rule }]);
      setEditing(id);
      setAnnouncement(`Added: ${read.ok ? checkSentence(read.rule) : "a new check"}.`);
    }} onCloseAutoFocus={event => { if (picked.current) event.preventDefault(); else focus.restore(event); }} />
  </div>;
}
