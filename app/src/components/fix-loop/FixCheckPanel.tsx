import { lazy, Suspense, useState, type RefObject } from "react";
import * as Panel from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { Skeleton } from "../ui/skeleton";
import type { FailedCase } from "./answers";
import { EMPTY_DRAFT } from "./draft";

// The forms bring every check with them, so a run page loads them only when somebody opens the panel.
const FixCheckBody = lazy(() => import("./FixCheckBody"));

/** A panel beside the run, so the evidence stays in view. `returnTo` gets the focus back when it closes. */
export function FixCheckPanel({ runId, failedCase, open, onOpenChange, returnTo, onLeave }: { runId: string; failedCase?: FailedCase; open: boolean; onOpenChange: (open: boolean) => void; returnTo: RefObject<HTMLElement | null>; onLeave: () => void }) {
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  return <Panel.Root open={open} onOpenChange={onOpenChange}><Panel.Portal>
    <Panel.Overlay className="fixed inset-0 z-50 bg-[color:var(--rp-scrim-soft)] data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0 motion-reduce:!animate-none" />
    <Panel.Content onCloseAutoFocus={event => { event.preventDefault(); returnTo.current?.focus(); }} className="fixed inset-y-0 right-0 z-50 flex w-full scroll-pb-48 scroll-pt-20 flex-col overflow-y-auto overscroll-contain bg-rp-surface text-rp-ink shadow-e4 outline-none duration-280 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:slide-in-from-right-8 data-[state=open]:fade-in-0 motion-reduce:!animate-none sm:w-[560px] sm:border-l sm:border-rp-line">
      <div className="sticky top-0 z-10 flex items-center justify-between gap-3 bg-rp-surface px-5 pb-3 pt-4 sm:px-6"><div className="min-w-0"><Panel.Title className="rp-subsection-title">Check my fix</Panel.Title>
        <Panel.Description className="text-xs leading-5 text-rp-ink-muted">Run the failed input again and let the checks decide.</Panel.Description></div>
        <Panel.Close className="-mr-2 flex size-11 shrink-0 items-center justify-center rounded-control text-rp-ink-muted hover:bg-rp-row-hover hover:text-rp-ink"><X aria-hidden="true" className="size-4" /><span className="sr-only">Close</span></Panel.Close></div>
      {open && <Suspense fallback={<Loading />}><FixCheckBody runId={runId} failedCase={failedCase} draft={draft} onDraft={setDraft} onLeave={onLeave} /></Suspense>}
    </Panel.Content></Panel.Portal></Panel.Root>;
}
export const Loading = () => <div role="status" aria-label="Loading" className="space-y-3 px-5 py-4 sm:px-6"><Skeleton className="h-7 w-1/2" /><Skeleton className="h-4 w-3/4" /><Skeleton className="h-24 w-full" /></div>;
