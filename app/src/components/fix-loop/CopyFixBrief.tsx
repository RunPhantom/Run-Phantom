import { useEffect, useId, useRef, useState } from "react";
import { Check, ClipboardCopy } from "lucide-react";
import { Button, type ButtonProps } from "../ui/button";
import { Dialog, DialogContent } from "../ui/dialog";
import { Textarea } from "../ui/input";
import { fixLoopApi } from "../../api/fix-loop";

/** For one failed case of a finished experiment. The text is the same as that of the MCP tool. */
export function CopyFixBrief({ experimentId, caseId, variant = "secondary", size = "sm" }: { experimentId: string; caseId: string; variant?: ButtonProps["variant"]; size?: ButtonProps["size"] }) {
  const [state, setState] = useState<"idle" | "busy" | "copied">("idle"), [error, setError] = useState(""), [text, setText] = useState<string | null>(null);
  const key = `${experimentId}\n${caseId}`, current = useRef(key), timer = useRef<ReturnType<typeof setTimeout>>(undefined), id = useId(), button = useRef<HTMLButtonElement>(null);
  current.current = key;
  useEffect(() => { setState("idle"); setError(""); setText(null); return () => clearTimeout(timer.current); }, [key]);
  // The button cannot hold the focus while it is busy.
  const wasBusy = useRef(false);
  useEffect(() => { if (state !== "busy" && wasBusy.current && document.activeElement === document.body && text === null) button.current?.focus(); wasBusy.current = state === "busy"; }, [state, text]);
  const copy = async () => {
    setState("busy"); setError("");
    let brief: string;
    try { brief = (await fixLoopApi.brief(experimentId, caseId)).text; }
    catch (cause) { if (current.current === key) { setState("idle"); setError(cause instanceof Error ? cause.message : "Could not write the brief."); } return; }
    if (current.current !== key) return;
    // A browser may refuse the clipboard, for example after a slow answer. The text is then shown to copy by hand.
    try { await navigator.clipboard.writeText(brief); } catch { if (current.current === key) { setState("idle"); setText(brief); } return; }
    if (current.current !== key) return;
    setState("copied"); timer.current = setTimeout(() => setState("idle"), 2500);
  };
  return <span className="inline-flex max-w-full flex-col items-start gap-1">
    <Button ref={button} variant={variant} size={size} loading={state === "busy"} onClick={() => void copy()} aria-describedby={error ? id : undefined} className="[@media(pointer:coarse)]:min-h-11">
      {state === "copied" ? <Check aria-hidden="true" /> : state === "idle" && <ClipboardCopy aria-hidden="true" />}{state === "copied" ? "Copied" : "Copy fix brief"}</Button>
    <span role="status" className="sr-only">{state === "copied" ? "Fix brief copied. Paste it into your coding agent." : ""}</span>
    {error && <span id={id} role="alert" className="text-xs text-rp-danger">{error}</span>}
    <Dialog open={text !== null} onOpenChange={open => { if (!open) setText(null); }}>
      <DialogContent title="Copy the fix brief" description="Your browser did not allow copying. Select the text and copy it." className="max-w-2xl" onCloseAutoFocus={event => { event.preventDefault(); button.current?.focus(); }}>
        <Textarea readOnly aria-label="Fix brief" value={text ?? ""} onFocus={event => event.currentTarget.select()} className="mt-4 h-80 font-mono text-xs" />
      </DialogContent>
    </Dialog>
  </span>;
}
