import { createContext, useCallback, useContext, useId, useLayoutEffect, useState } from "react";

export interface UnsavedWork {
  /** Finishes "Your … will be lost." */
  what: string;
  /** The query values this work belongs to. Changing any of them drops it; other query changes leave it alone. */
  belongsTo: readonly string[];
  /** Drops the work after the reader agrees. Needed when it would otherwise outlive the navigation. */
  discard?: () => void;
}
export interface LeaveGuardHandle {
  report: (id: string, work: UnsavedWork | null) => void;
  confirmLoss: (changing: readonly string[], action: () => void) => void;
  keepWork: (navigate: () => void) => void;
}

/** Set by LeaveGuard. Kept apart from it so parts shared with the team app do not pull in the local router and socket. */
export const UnsavedWorkContext = createContext<LeaveGuardHandle | null>(null);

// Layout effects here and in the parts that call `hold` finish before the typing event does. With passive effects, a click
// straight after typing left the page without a question.

/** Tells the page's LeaveGuard, when it has one, that this part holds unsaved work. `belongsTo` and `discard` must keep their identity between renders. */
export function useUnsavedWork(unsaved: boolean, what: string, belongsTo: readonly string[], discard?: () => void) {
  const report = useContext(UnsavedWorkContext)?.report, id = useId();
  useLayoutEffect(() => {
    if (!report || !unsaved) return;
    report(id, { what, belongsTo, discard });
    return () => report(id, null);
  }, [report, id, unsaved, what, belongsTo, discard]);
}

/**
 * Runs an action that will change these query values, asking first when unsaved work belongs to one of them.
 * Needed only where the action does more than navigate. The action must navigate before it first awaits.
 */
export function useConfirmLoss(): LeaveGuardHandle["confirmLoss"] {
  const guard = useContext(UnsavedWorkContext);
  return guard?.confirmLoss ?? ((_changing, action) => action());
}

const runNow = (navigate: () => void) => navigate();

/** Runs a navigation that follows a save or an import and carries unsaved work along, so it must not ask. It must navigate before it first awaits. */
export function useKeepWork(): LeaveGuardHandle["keepWork"] {
  return useContext(UnsavedWorkContext)?.keepWork ?? runNow;
}

/** Holds a part's unsaved draft above it, so the draft outlives a remount. It goes when `key` changes. */
export function useHeldDraft<T>(key: string) {
  const [held, setHeld] = useState<{ key: string; draft: T } | null>(null);
  if (held && held.key !== key) setHeld(null);
  const hold = useCallback((draft: T | null) => setHeld(draft && { key, draft }), [key]);
  return [held?.key === key ? held.draft : null, hold] as const;
}

/** True when the daemon no longer allows or has the data, as opposed to a read that failed and can be tried again. */
export function isRefusal(cause: unknown): boolean {
  return cause instanceof Error && "status" in cause && [401, 403, 404, 410].includes(Number(cause.status));
}

export function useWarnBeforeUnload(unsaved: boolean) {
  useLayoutEffect(() => {
    if (!unsaved) return;
    function warn(event: BeforeUnloadEvent) { event.preventDefault(); event.returnValue = true; }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);
}
