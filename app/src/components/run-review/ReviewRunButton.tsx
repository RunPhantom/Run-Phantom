import { useCallback, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ScanSearch } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "../ui/button";
import { useReturnFocus } from "../ui/confirm-dialog";
import { Dialog, DialogContent } from "../ui/dialog";
import { focusPanel, keepWhileEditing } from "./panel-events";
import { RunReviewPanel } from "./RunReviewPanel";

export const REVIEW_PANEL = "run-review-panel";
const PARAM = "review";

/** Opens the review of one run beside it. The open panel is part of the address, so Back closes it and returns to it from a step. */
export function ReviewRunButton({ runId, className, labelClassName }: { runId: string; className?: string; labelClassName?: string }) {
  const { pathname, search } = useLocation(), navigate = useNavigate(), button = useRef<HTMLButtonElement>(null), focus = useReturnFocus(() => button.current);
  const open = new URLSearchParams(search).get(PARAM) === "open";
  const setOpen = useCallback((next: boolean) => {
    const params = new URLSearchParams(search);
    if (next) params.set(PARAM, "open"); else params.delete(PARAM);
    const query = params.toString();
    void navigate(`${pathname}${query ? `?${query}` : ""}`, { replace: !next, preventScrollReset: true });
  }, [navigate, pathname, search]);
  return <>
    <Button ref={button} type="button" size="sm" variant="secondary" className={className} aria-haspopup="dialog" aria-label="Review run" title="Look for problems in this run" onClick={() => setOpen(true)}>
      <ScanSearch aria-hidden="true" /><span data-action-label className={labelClassName}>Review</span></Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent title="Review of this run" description="Reads the recorded steps. Nothing leaves this machine unless you ask a model." className={cn(REVIEW_PANEL)} onEscapeKeyDown={keepWhileEditing} onOpenAutoFocus={event => { focus.capture(); focusPanel(event); }} onCloseAutoFocus={focus.restore}>
        <RunReviewPanel key={runId} runId={runId} onLeave={() => undefined} />
      </DialogContent>
    </Dialog>
  </>;
}
