import { useRef, useState } from "react";
import { FlaskConical } from "lucide-react";
import { Button, type ButtonProps } from "../ui/button";
import { FixCheckPanel } from "./FixCheckPanel";
import { StatusMark } from "./StatusMark";
import { useFixLoopOverview } from "./use-overview";
import { answerFor, casesLeft, type FailedCase } from "./answers";
import { plural, VERDICT_STATUS } from "./words";

/**
 * For the header of a run. It appears when the run failed, when one of its checks failed, or when a fix check already belongs to it.
 * After a check it shows the answer, so nobody has to open the panel to read it.
 */
export function FixCheckButton(props: FixCheckButtonProps) {
  // Another run in the same page is another button, so nothing of the last run stays open or written.
  return <RunFixCheck key={`${props.runId}:${props.failedCase?.experimentId}:${props.failedCase?.caseId}`} {...props} />;
}
interface FixCheckButtonProps { runId: string; runFailed: boolean; /** Set beside a failed case. The button then answers for that case only. */ failedCase?: FailedCase; variant?: ButtonProps["variant"]; size?: ButtonProps["size"]; className?: string; /** For the words before the first check. An answer always stays readable. */ labelClassName?: string }
function RunFixCheck({ runId, runFailed, failedCase, variant = "secondary", size = "sm", className, labelClassName }: FixCheckButtonProps) {
  const [open, setOpen] = useState(false), button = useRef<HTMLButtonElement>(null), { data } = useFixLoopOverview(runId), latest = data && answerFor(data, failedCase);
  // Some cases were shown to be fixed, and others were not checked again.
  const left = !failedCase && data && !latest && data.checks.length ? casesLeft(data).length : 0;
  if (!open && !runFailed && !latest && !failedCase && !data?.sources.some(source => source.kind === "experiment")) return null;
  const running = latest?.status === "running";
  return <>
    <Button ref={button} variant={variant} size={size} className={className} onClick={() => setOpen(true)} aria-haspopup="dialog">
      {latest ? <StatusMark status={running ? "running" : VERDICT_STATUS[latest.result.verdict]} word="none" /> : <FlaskConical aria-hidden="true" />}
      {running ? "Checking the fix" : latest ? latest.result.headline : left ? `${plural(left, "case")} left to check` : <span className={labelClassName}>Check my fix</span>}</Button>
    <FixCheckPanel runId={runId} failedCase={failedCase} open={open} onOpenChange={setOpen} returnTo={button} onLeave={() => setOpen(false)} />
  </>;
}
