import { useEffect, useRef, useState } from "react";
import { NavigationType, useNavigationType } from "react-router-dom";

/**
 * Local state that mirrors one query value, or a whole query that several fields share. The router applies a new query
 * in a transition, which is too late for a controlled field: fast typing would lose letters, a cleared filter would
 * come back and a checkbox would flash back.
 */
export function useMirroredParam(value: string, write: (next: string, replace: boolean) => void): [string, (next: string, replace?: boolean) => void] {
  const [local, setLocal] = useState(value), arrival = useNavigationType();
  const pending = useRef<string[]>([]), seen = useRef(value);
  useEffect(() => {
    if (seen.current === value) return;
    seen.current = value;
    // Back and Forward are never an echo of a local change, even when they land on a value that was just typed.
    const own = arrival === NavigationType.Pop ? -1 : pending.current.indexOf(value);
    if (own >= 0) pending.current.splice(0, own + 1);
    else { pending.current = []; setLocal(value); }
  }, [value, arrival]);
  // Back can undo a change before the router has rendered it. The value then never changes, so the effect above does not run.
  useEffect(() => {
    const undone = () => { pending.current = []; setLocal(seen.current); };
    window.addEventListener("popstate", undone);
    return () => window.removeEventListener("popstate", undone);
  }, []);
  return [local, (next, replace = true) => {
    if (next === local) return;
    pending.current.push(next);
    setLocal(next);
    write(next, replace);
  }];
}
