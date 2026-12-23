import type { MeasuredChange } from "../../../../src/evaluations/measured-change";
import { plural } from "../../utils/helpers";
import { largestText, measuredText } from "./measured-text";

/** Stands beside the gate, which only speaks about results. More time or cost can be worth it, so no direction is coloured as bad. */
export function MeasuredChanges({ changes, repeated, onOpenCase }: { changes: readonly MeasuredChange[]; repeated: boolean; onOpenCase: (caseId: string) => void }) {
  if (!changes.length) return null;
  const notPassed = Math.max(...changes.map(item => item.notPassed));
  return <section aria-label="Time, tokens and cost" className="measured-changes">
    <h2>Average per case, baseline → candidate{repeated && ". A case that ran several times counts once, with the average of its runs"}</h2>
    <dl>{changes.map(change => {
      const { name, value, detail, gap } = measuredText(change), { largest } = change;
      return <div key={change.metric}><dt>{name}</dt><dd>
        <strong data-missing={!value || undefined}>{value ?? "Not measured"}</strong>
        <p>{detail}{gap && ` ${gap}`}</p>
        {largest && change.measured > 1 && <p>Largest rise: <button type="button" onClick={() => onOpenCase(largest.caseId)}>{largest.caseName}</button> {largestText(change)}</p>}
      </dd></div>;
    })}</dl>
    {notPassed > 0 && <p className="evaluation-meta">{plural(notPassed, "measured case")} did not pass in every run. A run that fails can stop early, which also makes it faster and cheaper.</p>}
    <p className="evaluation-meta">Time also depends on how busy this machine and the model provider were. None of this changes the release gate.</p>
  </section>;
}
