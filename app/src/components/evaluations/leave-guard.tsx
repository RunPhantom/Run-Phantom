import { useCallback, useRef, useState, type ReactNode } from "react";
import { useBlocker } from "react-router-dom";
import { useRunPhantomEvent } from "../../hooks/use-runphantom-ws";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { UnsavedWorkContext, useWarnBeforeUnload } from "./unsaved-work";

/** Asks before leaving a page whose parts hold unsaved work. The router allows one blocker at a time, so they share this one. */
export function LeaveGuard({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  const [unsaved, setUnsaved] = useState<ReadonlySet<string>>(new Set());
  const leaving = useRef(false);
  const report = useCallback((id: string, held: boolean) => setUnsaved(previous => {
    if (previous.has(id) === held) return previous;
    const next = new Set(previous);
    if (held) next.add(id);
    else next.delete(id);
    return next;
  }), []);
  const dirty = unsaved.size > 0;
  const blocker = useBlocker(({ currentLocation, nextLocation }) => dirty && currentLocation.pathname !== nextLocation.pathname);
  useWarnBeforeUnload(dirty);
  useRunPhantomEvent("clear", () => { if (blocker.state === "blocked") blocker.reset(); });
  return <UnsavedWorkContext.Provider value={report}>
    {children}
    <ConfirmDialog open={blocker.state === "blocked"} title={title} description={description} confirmLabel="Discard changes"
      onOpenChange={open => { if (!open && blocker.state === "blocked" && !leaving.current) blocker.reset(); }}
      onConfirm={() => {
        if (blocker.state !== "blocked") return;
        leaving.current = true;
        blocker.proceed();
      }} />
  </UnsavedWorkContext.Provider>;
}
