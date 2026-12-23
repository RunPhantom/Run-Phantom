import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, CircleAlert, ExternalLink, Info, ListChecks } from "lucide-react";
import type { ReviewFinding } from "../../api/run-review";
import { traceSpanPath } from "../../utils/navigation";
import { Button } from "../ui/button";
import { CreateCheck } from "./CreateCheck";

export function FindingCard({ finding, runId, onLeave, newTab }: {
  finding: ReviewFinding; runId: string;
  /** Called when a link opens another page, so that the panel can make way. */
  onLeave: () => void;
  /** A selection of runs is not part of the address, so its links leave it open. */
  newTab: boolean;
}) {
  const [creating, setCreating] = useState(false), title = useId(), create = useRef<HTMLButtonElement>(null), closed = useRef(false);
  useEffect(() => { if (!creating && closed.current) { closed.current = false; create.current?.focus(); } }, [creating]);
  const { level, steps, said, found, check, noCheck } = finding, Icon = level === "problem" ? CircleAlert : Info;
  return <li className="run-review-finding" data-level={level} aria-labelledby={title}>
    <div className="run-review-finding-head"><Icon aria-hidden="true" /><div><h4 id={title}>{finding.title}</h4><p>{finding.detail}</p></div></div>
    {(said || found) && <dl className="run-review-evidence">
      {said && <div><dt>The reply says</dt><dd>{said}</dd></div>}
      {found && <div><dt>The run recorded</dt><dd>{found}</dd></div>}
    </dl>}
    <div className="run-review-actions">
      {steps.map(step => <Button key={step.spanId} asChild size="sm" variant="secondary">
        <Link to={traceSpanPath("/runs", runId, step.spanId)} {...(newTab ? { target: "_blank", rel: "noreferrer" } : { onClick: onLeave })}>
          <span className="run-review-step">Open {step.name}</span>{newTab ? <><ExternalLink aria-hidden="true" /><span className="sr-only">(opens a new tab)</span></> : <ArrowRight aria-hidden="true" />}</Link></Button>)}
      {check && !creating && <Button ref={create} aria-describedby={title} size="sm" variant="secondary" onClick={() => setCreating(true)}><ListChecks aria-hidden="true" />Create check</Button>}
    </div>
    {!check && noCheck && level === "problem" && <p className="run-review-meta">{noCheck}</p>}
    {check && creating && <CreateCheck check={check} runId={runId} title={finding.title} onClose={() => { closed.current = true; setCreating(false); }} onLeave={onLeave} newTab={newTab} note={level === "note"} />}
  </li>;
}
