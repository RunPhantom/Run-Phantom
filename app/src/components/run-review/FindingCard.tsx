import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, CircleAlert, Info, ListChecks } from "lucide-react";
import type { ReviewFinding } from "../../api/run-review";
import { traceSpanPath } from "../../utils/navigation";
import { Button } from "../ui/button";
import { CreateCheck } from "./CreateCheck";

export function FindingCard({ finding, runId, onLeave }: { finding: ReviewFinding; runId: string; /** Called when a link opens another page, so that the panel can make way. */ onLeave: () => void }) {
  const [creating, setCreating] = useState(false), title = useId();
  const { level, steps, said, found, check, noCheck } = finding, Icon = level === "problem" ? CircleAlert : Info;
  return <li className="run-review-finding" data-level={level} aria-labelledby={title}>
    <div className="run-review-finding-head"><Icon aria-hidden="true" /><div><h4 id={title}>{finding.title}</h4><p>{finding.detail}</p></div></div>
    {(said || found) && <dl className="run-review-evidence">
      {said && <div><dt>The reply says</dt><dd>{said}</dd></div>}
      {found && <div><dt>The run recorded</dt><dd>{found}</dd></div>}
    </dl>}
    <div className="run-review-actions">
      {steps.map((step, index) => <Button key={step.spanId} asChild size="sm" variant="secondary">
        <Link to={traceSpanPath("/runs", runId, step.spanId)} onClick={onLeave} aria-label={`Open ${step.name}${steps.filter(other => other.name === step.name).length > 1 ? `, step ${index + 1}` : ""}`}>
          <span className="run-review-step">Open {step.name}</span><ArrowRight aria-hidden="true" /></Link></Button>)}
      {check && !creating && <Button size="sm" variant="secondary" onClick={() => setCreating(true)}><ListChecks aria-hidden="true" />Create check</Button>}
    </div>
    {!check && noCheck && level === "problem" && <p className="run-review-meta">{noCheck}</p>}
    {check && creating && <CreateCheck check={check} runId={runId} title={finding.title} onClose={() => setCreating(false)} onLeave={onLeave} />}
  </li>;
}
