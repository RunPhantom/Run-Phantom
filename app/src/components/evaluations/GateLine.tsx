import { useState } from "react";
import { Ban, CircleHelp, ShieldCheck } from "lucide-react";
import { changeDetails, changeStrength } from "../../../../src/evaluations/change-strength";
import { costNote, decideGate, noDecision, removedSentence, type GateLimits } from "../../../../src/evaluations/gate";
import type { ReleaseView } from "../../api/evaluations-c";
import { Input } from "../ui/input";
import { Field } from "./field";
import { CopyText } from "./outcome";
import { gateCommand } from "./results-model";
import { useLocalService } from "../../shell/otlp";

const LABELS = { passes: "Passes", blocked: "Blocked", noDecision: "No decision" } as const, ICONS = { passes: ShieldCheck, blocked: Ban, noDecision: CircleHelp };
const STATES = { met: "Met", notMet: "Not met", unknown: "Could not check" } as const;
const LIMITS = [{ key: "durationMs", label: "Most extra time per case (ms)" }, { key: "totalTokens", label: "Most extra tokens per case" }, { key: "costUsd", label: "Most extra cost per case (USD)" }] as const;
const CI_GUIDE = "https://github.com/RunPhantom/Run-Phantom/blob/main/docs/dataset-runs.md#in-a-ci-job";
type LimitText = Partial<Record<keyof GateLimits, string>>;

export function readLimits(text: LimitText): { limits: GateLimits; invalid: string[] } {
  const limits: GateLimits = {}, invalid: string[] = [];
  for (const { key, label } of LIMITS) {
    const raw = text[key]?.trim();
    if (!raw) continue;
    const value = Number(raw);
    // The command reads at most 64 characters.
    if (/^\d+(\.\d+)?$/.test(raw) && raw.length <= 64 && Number.isFinite(value) && (key !== "totalTokens" || Number.isSafeInteger(value))) limits[key] = value; else invalid.push(label);
  }
  return { limits, invalid };
}

export function CopyGateCommand({ candidate, baseline, limits, disabled }: { candidate: string; baseline: string | null; limits?: GateLimits; disabled?: boolean }) {
  const { data, isPending } = useLocalService();
  return <>
    <CopyText label="Copy check command" text={gateCommand(candidate, baseline, limits, undefined, data)} disabled={disabled || isPending} />
    <p className="evaluation-meta basis-full">The copied command checks this saved result again, on this computer. A CI job uses <a className="font-medium text-rp-blue hover:underline" href={CI_GUIDE} target="_blank" rel="noopener noreferrer"><code>runphantom eval exec</code></a>.</p>
  </>;
}
/** The decision the command would give for the same evidence. Both call `decideGate`. */
export function GateLine({ view, running, baseline, onOpenCase }: { view: ReleaseView; running: boolean; baseline: string | null; onOpenCase: (caseId: string) => void }) {
  const [text, setText] = useState<LimitText>({}), { limits, invalid } = readLimits(text), { evidence, waiting } = view;
  const blockedByBaseline = waiting && baseline, result = blockedByBaseline ? noDecision(waiting.message) : invalid.length ? noDecision(`${invalid[0]} is not a valid limit. Use a plain number of 0 or more${invalid[0] === LIMITS[1].label ? ", without decimals" : ""}.`) : decideGate(evidence, limits);
  const Icon = ICONS[result.decision], names = new Map(evidence.cases.map(item => [item.caseId, item.caseName])), worse = result.requirements.find(item => item.id === "noRegressions")?.caseIds.length ?? 0;
  const twoWays = costNote(evidence.cases), strength = view.comparison && changeStrength(view.comparison.summary, worse - result.counts.regressions - result.counts.newFailures);
  return <section aria-label="Release gate" className="gate-line" data-decision={result.decision}>
    <div className="gate-head"><p className="gate-verdict"><Icon aria-hidden="true" /><span>Release gate</span><strong>{running ? "Waiting" : evidence.problems.includes("outdated") ? "Out of date" : LABELS[result.decision]}</strong></p>
      <p role="status" className="gate-summary">{running ? "This experiment is still running." : result.summary}</p>
      <CopyGateCommand candidate={view.candidateId} baseline={baseline} limits={limits} disabled={invalid.length > 0} /></div>
    {!!result.removedCases.length && <p className="[overflow-wrap:anywhere]">{removedSentence(result.removedCases.length)}: {result.removedCases.join(", ")}</p>}
    {strength && <p>{strength.sentence}</p>}
    {twoWays && <p>{twoWays}</p>}
    {!running && <details><summary>Details</summary><div className="space-y-4">
      {strength && <p>{changeDetails(strength)}</p>}
      {!!result.requirements.length && <ul aria-label="Requirements" className="gate-requirements">{result.requirements.map(({ id, label, state, caseIds }) => <li key={id} data-state={state}><span className="gate-state">{STATES[state]}</span><span>{label}</span>
        {!!caseIds.length && state !== "met" && <span className="gate-cases">{caseIds.slice(0, 8).map(caseId => <button key={caseId} type="button" onClick={() => onOpenCase(caseId)}>{names.get(caseId)}</button>)}{caseIds.length > 8 && <span className="evaluation-meta">and {caseIds.length - 8} more</span>}</span>}</li>)}</ul>}
      {evidence.baselineId !== null && !blockedByBaseline && <fieldset className="gate-limits"><legend>Limits for this check and for the copied command</legend>{LIMITS.map(({ key, label }) => <Field key={key} label={label}><Input inputMode="decimal" aria-invalid={invalid.includes(label) || undefined} placeholder="No limit" value={text[key] ?? ""} onChange={event => setText({ ...text, [key]: event.target.value })} /></Field>)}</fieldset>}
      <p className="evaluation-meta">Exit code 0 passes, 1 blocks, 2 gives no decision.</p>
    </div></details>}
  </section>;
}
