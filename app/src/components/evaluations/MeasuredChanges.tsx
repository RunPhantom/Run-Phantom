import type { MeasuredChanges as Changes } from "../../../../src/evaluations/measured-change";
import { largestText, measuredNotes, measuredText } from "./measured-text";

/** More time or cost can be worth it, so no direction is coloured as bad. */
export function MeasuredChanges({ changes, onOpenCase }: { changes: Changes; onOpenCase: (caseId: string) => void }) {
  return <section aria-label="Time, tokens and cost" className="measured-changes">
    <h2>Average per case, baseline → candidate</h2>
    <dl>{changes.metrics.map(change => {
      const { name, value, detail } = measuredText(change), { largest } = change;
      return <div key={change.metric}><dt>{name}</dt><dd>
        <strong data-missing={!value || undefined}>{value ?? "Not measured"}</strong>
        <p>{detail}</p>
        {largest && change.measured > 1 && <p>Largest rise: <button type="button" aria-label={`${largest.caseName}, largest rise in ${name.toLowerCase()}`} onClick={() => onOpenCase(largest.caseId)}>{largest.caseName}</button> {largestText(change)}</p>}
      </dd></div>;
    })}</dl>
    {measuredNotes(changes).map(note => <p key={note} className="evaluation-meta">{note}</p>)}
  </section>;
}
