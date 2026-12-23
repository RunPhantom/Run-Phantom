import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useBlocker, useLocation, type Location } from "react-router-dom";
import { useRunPhantomMessage } from "../../hooks/use-runphantom-ws";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { UnsavedWorkContext, useWarnBeforeUnload, type UnsavedWork } from "./unsaved-work";

const names = new Intl.ListFormat("en", { type: "conjunction" });

/** Asks before a navigation drops unsaved work held by a part of this page. The router allows one blocker at a time, so the parts share this one. */
export function LeaveGuard({ title, children }: { title: string; children: ReactNode }) {
  const here = useLocation();
  const [held, setHeld] = useState<ReadonlyMap<string, UnsavedWork>>(new Map());
  const [pending, setPending] = useState<{ changing: readonly string[]; lost: UnsavedWork[]; action: () => void } | null>(null);
  const latest = useRef(held);
  latest.current = held;
  const leaving = useRef(false), allowed = useRef(false), cleared = useRef(false);
  const report = useCallback((id: string, work: UnsavedWork | null) => setHeld(previous => {
    const next = new Map(previous);
    if (work) next.set(id, work);
    else next.delete(id);
    return next;
  }), []);
  const confirmLoss = useCallback((changing: readonly string[], action: () => void) => {
    const lost = [...latest.current.values()].filter(work => work.belongsTo.some(name => changing.includes(name)));
    if (lost.length) setPending({ changing, lost, action });
    else action();
  }, []);
  const keepWork = useCallback((navigate: () => void) => {
    allowed.current = true;
    try { navigate(); } finally { allowed.current = false; }
  }, []);
  // Reads the ref because the router registers a new blocker function only after paint.
  const lostBetween = (current: Pick<Location, "pathname" | "search">, next: Pick<Location, "pathname" | "search">) => {
    const before = new URLSearchParams(current.search), after = new URLSearchParams(next.search);
    return [...latest.current.values()].filter(work => current.pathname !== next.pathname || work.belongsTo.some(name => before.get(name) !== after.get(name)));
  };
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    !cleared.current && !allowed.current && lostBetween(currentLocation, nextLocation).length > 0);
  useWarnBeforeUnload(held.size > 0);
  // Raw messages arrive before event listeners, so this runs before the workspace resets its URL. That reset must not be held back.
  useRunPhantomMessage<{ event?: string }>(message => {
    if (message?.event !== "clear") return;
    cleared.current = true;
    setPending(null);
    if (blocker.state === "blocked") blocker.reset();
  });
  // The work can be saved while the question is open. Nothing is lost then, so there is nothing to ask.
  const stillLost = !pending || [...held.values()].some(work => work.belongsTo.some(name => pending.changing.includes(name)));
  useEffect(() => { if (!stillLost) setPending(null); }, [stillLost]);
  const guard = useMemo(() => ({ report, confirmLoss, keepWork }), [report, confirmLoss, keepWork]);
  const blocked = blocker.state === "blocked";
  const lost = blocked ? lostBetween(here, blocker.location) : pending?.lost ?? [];
  return <UnsavedWorkContext.Provider value={guard}>
    {children}
    <ConfirmDialog open={blocked || !!pending} title={title} confirmLabel="Discard changes"
      description={lost.length ? `Your ${names.format(lost.map(work => work.what))} will be lost.` : "Your unsaved work will be lost."}
      onOpenChange={open => {
        if (open) return;
        setPending(null);
        // ConfirmDialog also closes after a confirmed action, when this render still sees the blocker as blocked.
        if (leaving.current) leaving.current = false;
        else if (blocked) blocker.reset();
      }}
      onConfirm={() => {
        if (blocked) {
          leaving.current = true;
          blocker.proceed();
        } else if (pending) keepWork(pending.action);
        for (const work of lost) work.discard?.();
      }} />
  </UnsavedWorkContext.Provider>;
}
