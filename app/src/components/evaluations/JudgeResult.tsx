import { Check, CircleHelp, X } from "lucide-react";
import { Link } from "react-router-dom";
import type { CaseResult, RubricRule, RuleResult } from "../../../../src/evaluations/protocol";
import { GENERAL_REQUIREMENT, onlyCountsAgainst } from "../../../../src/evaluations/judge-request";
import { experimentPath } from "../../pages/evaluations/legacy-path";
import { JudgeUsageLine } from "./JudgeCost";
import { fullTime } from "../../utils/dates";

type Met = NonNullable<RuleResult["requirements"]>[number]["met"];
const WORDS = { yes: { label: "Met", Icon: Check }, no: { label: "Not met", Icon: X }, unknown: { label: "Cannot tell", Icon: CircleHelp } } as const satisfies Record<Met, unknown>;
/** On a run with a gap, the missing part can still break what seems met. */
const NOTHING_AGAINST = { label: "No fault seen", Icon: CircleHelp } as const;
const ORDER: Record<Met, number> = { no: 0, unknown: 1, yes: 2 };

function Provenance({ check, rule, running }: { check: RuleResult; rule: RubricRule | undefined; running: boolean }) {
  if (running && check.reason === "Pending evaluation") return <p className="text-rp-ink-muted">{check.sent ? "Waiting for the judge to answer." : "Not judged yet."}</p>;
  if (check.reusedFrom) return <p className="text-rp-ink-muted">Reused from <Link to={experimentPath(check.reusedFrom.experimentId)}>an earlier experiment</Link>, judged {fullTime(check.reusedFrom.judgedAt)}. No call was made.</p>;
  if (check.usage) return <>
    <JudgeUsageLine usage={check.usage} />
    {check.evaluatorVersion === "rubric:3" && check.usage.costUsd === null && <p className="text-rp-ink-muted">A request was sent. Its highest possible price counts toward your limit.</p>}
  </>;
  if (check.requirements && rule?.provider === "local") return <p className="text-rp-ink-muted">Judged by {rule.model} on this machine. Not priced.</p>;
  if (check.sent && rule) return <p className="text-rp-ink-muted">Sent to {rule.model} on this machine, without an answer that counts. Not priced.</p>;
  if (check.evaluatorVersion === "rubric:3") return <p className="text-rp-ink-muted">Nothing was sent to a judge for this check.</p>;
  return <JudgeUsageLine usage={check.usage} />;
}

/** The answer to each requirement, broken ones first, with the step that the judge cited. */
export function JudgeResult({ check, rule, result, running }: { check: RuleResult; rule: RubricRule | undefined; result: Pick<CaseResult, "runId" | "snapshot" | "case">; running: boolean }) {
  const { runId, snapshot, case: { input, expectedAnswer } } = result, isOpen = !!rule && !!check.requirements && onlyCountsAgainst(rule, snapshot, input, expectedAnswer);
  const texts = new Map(rule?.requirements?.map(item => [item.id, item.text]));
  const rows = check.requirements && [...check.requirements].sort((a, b) => ORDER[a.met] - ORDER[b.met]);
  return <>
    {rows && <ul aria-label="Requirements" className="judge-answers">{rows.map(({ id, met, note, spanId }) => {
      const { label, Icon } = met === "yes" && isOpen ? NOTHING_AGAINST : WORDS[met];
      return <li key={id} data-met={met === "yes" && isOpen ? "open" : met}>
        <span className="judge-answer-verdict"><Icon aria-hidden="true" />{label}</span>
        <div className="min-w-0">
          <p className="judge-answer-text">{texts.get(id) ?? (id === GENERAL_REQUIREMENT ? rule?.rubric : undefined) ?? id}</p>
          {(note || spanId) && <p className="judge-answer-note">{note}{note && spanId ? " " : ""}{spanId && <Link to={`/runs/${encodeURIComponent(runId)}/span/${encodeURIComponent(spanId)}`}>Open cited step</Link>}</p>}
        </div>
      </li>;
    })}</ul>}
    <Provenance check={check} rule={rule} running={running} />
  </>;
}
