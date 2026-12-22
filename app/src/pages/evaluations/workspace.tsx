import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";

export interface EvaluationWorkspace {
  /** False once the daemon has cleared its data, so a late response cannot bring old work back. */
  isCurrent: () => boolean;
  /** Shows a message on this page, or on the page an action is about to open. */
  notify: (text: string, destination?: string) => void;
  notice: string;
}

export const EvaluationWorkspaceContext = createContext<EvaluationWorkspace | null>(null);

export function useEvaluationWorkspace(): EvaluationWorkspace {
  const workspace = useContext(EvaluationWorkspaceContext);
  if (!workspace) throw new Error("Evaluation pages render inside EvaluationsLayout.");
  return workspace;
}

/** Like `isCurrent`, and also false after the calling component has left the screen. */
export function useIsCurrent(): () => boolean {
  const { isCurrent } = useEvaluationWorkspace();
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return useCallback(() => mounted.current && isCurrent(), [isCurrent]);
}

/** A message stays with the page it belongs to. It also waits while a draft guard holds back the page it names. */
export function useNotice() {
  const { pathname } = useLocation();
  const [notice, setNotice] = useState<{ text: string; paths: string[] } | null>(null);
  const notify = useCallback((text: string, destination?: string) => {
    const paths = [window.location.pathname];
    if (destination) paths.push(new URL(destination, window.location.origin).pathname);
    setNotice({ text, paths });
  }, []);
  useEffect(() => {
    setNotice(current => !current ? null
      : current.paths.at(-1) === pathname ? { ...current, paths: [pathname] }
        : current.paths.includes(pathname) ? current : null);
  }, [pathname]);
  const clear = useCallback(() => setNotice(null), []);
  return { notice: notice?.paths.includes(pathname) ? notice.text : "", notify, clear };
}

export const NOTICE_ID = "evaluation-notice";

export function WorkspaceNotice() {
  const { notice } = useEvaluationWorkspace();
  return notice ? <p id={NOTICE_ID} role="status" className="evaluation-notice">{notice}</p> : null;
}
