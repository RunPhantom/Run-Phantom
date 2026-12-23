import { useRef, useState } from "react";
import { FlaskConical } from "lucide-react";
import { Button, type ButtonProps } from "../ui/button";
import { FixCheckPanel } from "./FixCheckPanel";
import { StatusMark } from "./StatusMark";
import { useFixLoopOverview } from "./use-overview";
import { VERDICT_STATUS } from "./words";

/**
 * For the header of a run. It appears when the run failed, when one of its checks failed, or when a fix check already belongs to it.
 * After a check it shows the answer, so nobody has to open the panel to read it.
 */
export function FixCheckButton(props: FixCheckButtonProps) {
  // Another run in the same page is another button, so nothing of the last run stays open or written.
  return <RunFixCheck key={props.runId} {...props} />;
}
interface FixCheckButtonProps { runId: string; runFailed: boolean; variant?: ButtonProps["variant"]; size?: ButtonProps["size"]; className?: string; /** For the words before the first check. An answer always stays readable. */ labelClassName?: string }
function RunFixCheck({ runId, runFailed, variant = "secondary", size = "sm", className, labelClassName }: FixCheckButtonProps) {
  const [open, setOpen] = useState(false), button = useRef<HTMLButtonElement>(null), { data } = useFixLoopOverview(runId), latest = data?.checks[0];
  if (!open && !runFailed && !latest && !data?.sources.some(source => source.kind === "experiment")) return null;
  const running = latest?.status === "running";
  return <>
    <Button ref={button} variant={variant} size={size} className={className} onClick={() => setOpen(true)} aria-haspopup="dialog">
      {latest ? <StatusMark status={running ? "running" : VERDICT_STATUS[latest.result.verdict]} word="none" /> : <FlaskConical aria-hidden="true" />}
      {running ? "Checking the fix" : latest ? latest.result.headline : <span className={labelClassName}>Check my fix</span>}</Button>
    <FixCheckPanel runId={runId} open={open} onOpenChange={setOpen} returnTo={button} onLeave={() => setOpen(false)} />
  </>;
}
