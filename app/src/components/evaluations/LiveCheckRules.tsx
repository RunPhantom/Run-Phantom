import { useImperativeHandle, useState, type Ref } from "react";
import { Plus } from "lucide-react";
import type { Rule } from "../../api/evaluations";
import { Button } from "../ui/button";
import { buildRule, emptyRule, ruleDraft, RuleEditor, type RuleDraft } from "./RuleEditor";

const MAX_RULES = 8;
export interface LiveCheckRulesHandle {
  /** The finished rules. Throws with what is missing. */
  read(): Rule[];
}
/** The conditions of a live check. A model never decides one, because a live check runs on every run. */
export function LiveCheckRules({ initial, onChange, ref }: { initial: readonly Rule[]; onChange: () => void; ref: Ref<LiveCheckRulesHandle> }) {
  const [drafts, setDrafts] = useState<RuleDraft[]>(() => initial.length ? initial.map(ruleDraft) : [{ ...emptyRule(), kind: "errors" }]);
  const update = (next: RuleDraft[]) => { setDrafts(next); onChange(); };
  useImperativeHandle(ref, () => ({
    read: () => drafts.map((draft, index) => {
      if (draft.kind === "rubric") throw new Error("Live checks run on every run, so they cannot use a model. Choose another kind of check.");
      try { return buildRule(draft); } catch (error) { throw new Error(drafts.length > 1 ? `Rule ${index + 1}: ${(error as Error).message}` : (error as Error).message); }
    }),
  }), [drafts]);
  return <div className="live-rules">
    {drafts.map((draft, index) => <RuleEditor key={index} index={index} draft={draft} onChange={next => update(drafts.map((item, at) => at === index ? next : item))}
      onRemove={drafts.length > 1 ? () => update(drafts.filter((_, at) => at !== index)) : undefined} />)}
    <Button type="button" variant="outline" size="sm" disabled={drafts.length >= MAX_RULES} onClick={() => update([...drafts, emptyRule()])}><Plus aria-hidden="true" />Add another rule</Button>
  </div>;
}
