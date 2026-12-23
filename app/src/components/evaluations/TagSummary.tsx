import type { Status } from "../../../../src/evaluations/protocol";
import { tagResults, UNTAGGED } from "../../../../src/evaluations/tag-results";

export function TagSummary({ cases, mustPass, selected, onSelect }: { cases: ReadonlyArray<{ tags: string[] | null; status: Status }>; mustPass: readonly string[]; selected: string; onSelect: (tag: string) => void }) {
  const rows = tagResults(cases, mustPass);
  if (!rows.some(row => row.tag !== UNTAGGED)) return null;
  return <details className="tag-summary"><summary>Results by tag</summary>
    <div className="evaluation-table-scroll" role="region" aria-label="Results by tag" tabIndex={0}><table className="results-table tag-table"><thead><tr><th scope="col">Tag</th><th scope="col">Passed</th><th scope="col">Failed</th><th scope="col">Could not check</th><th scope="col">Must pass</th></tr></thead>
      <tbody>{rows.map(row => { const key = row.tag === UNTAGGED ? "untagged:" : `tag:${row.tag}`; return <tr key={key} data-selected={selected === key}>
        <th scope="row">{row.total ? <button type="button" aria-pressed={selected === key} onClick={() => onSelect(selected === key ? "" : key)}>{row.tag || "Untagged"}</button> : <span>{row.tag}</span>}</th>
        <td>{row.pass} of {row.total}</td><td>{row.fail}</td><td>{row.inconclusive}</td><td>{row.mustPass ? row.total ? "Yes" : "Yes, but no case has this tag" : "No"}</td></tr>; })}</tbody></table></div>
    <p className="evaluation-meta">A case can have several tags, so rows can add up to more than {cases.length}.</p>
  </details>;
}
