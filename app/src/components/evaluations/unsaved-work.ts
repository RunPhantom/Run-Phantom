import { createContext, useContext, useEffect, useId } from "react";

/** Set by LeaveGuard. Kept apart from it so parts shared with the team app do not pull in the local router and socket. */
export const UnsavedWorkContext = createContext<((id: string, unsaved: boolean) => void) | null>(null);

/** Tells the page's LeaveGuard, when it has one, that this part holds unsaved work. */
export function useUnsavedWork(unsaved: boolean) {
  const report = useContext(UnsavedWorkContext), id = useId();
  useEffect(() => {
    if (!report) return;
    report(id, unsaved);
    return () => report(id, false);
  }, [report, id, unsaved]);
}

export function useWarnBeforeUnload(unsaved: boolean) {
  useEffect(() => {
    if (!unsaved) return;
    function warn(event: BeforeUnloadEvent) { event.preventDefault(); event.returnValue = true; }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);
}
