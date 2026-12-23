import type { ReportedRule } from "../../../../../src/evaluations/protocol";
import { FormGrid, NumberField, SuggestField, type RuleForm, type RuleFormProps } from "./form";

function ReportedForm({ rule: given, onChange, facts }: RuleFormProps) {
  const rule = given as ReportedRule;
  const set = ({ name, minScore, checkerVersion }: Omit<ReportedRule, "kind">) => onChange({ kind: "reported", name, ...(minScore === undefined ? {} : { minScore }), ...(checkerVersion ? { checkerVersion } : {}) });
  return <FormGrid>
    <SuggestField label="Name of your check" value={rule.name} options={facts.reported} maxLength={128} placeholder={facts.reported[0] ?? "refund-matches-ledger"} onChange={name => set({ ...rule, name: name.trim() })} />
    <NumberField label="Lowest score (optional)" min={0} value={rule.minScore} onChange={minScore => set({ ...rule, minScore })} hint="From 0 to 1." />
    <SuggestField label="Checker version (optional)" value={rule.checkerVersion ?? ""} options={[]} maxLength={64} onChange={checkerVersion => set({ ...rule, checkerVersion: checkerVersion.trim() })} hint="A report from another version is not counted." />
    <details className="check-wide"><summary>How your code reports a check</summary>
      <pre className="overflow-x-auto">{`span.addEvent("runphantom.check", {
  "runphantom.check.name": "${rule.name || "refund-matches-ledger"}",
  "runphantom.check.result": "pass", // pass, fail or inconclusive
  "runphantom.check.score": 1,       // optional, 0 to 1
});`}</pre>
      <p className="evaluation-hint mt-2">Add it to any span of the run, once. Reporting the same check twice leaves it undecided.</p></details>
  </FormGrid>;
}
export const reportedForm: RuleForm<"reported"> = { kind: "reported", title: "Reported by your code", ready: true, create: () => ({ kind: "reported", name: "" }), Form: ReportedForm };
