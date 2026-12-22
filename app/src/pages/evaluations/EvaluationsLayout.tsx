import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { matchPath, NavigationType, Outlet, useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { EvaluationNavigation } from "../../components/evaluations/EvaluationNavigation";
import { ReviewDraftsProvider } from "../../components/evaluations/review-drafts";
import { useRunPhantomEvent } from "../../hooks/use-runphantom-ws";
import { CONVERSATIONS_PATH, DATASETS_PATH, EVALUATIONS_PATH, EXPERIMENTS_PATH, LIVE_PATH, NEW_CASE_PATH, REPORTS_PATH } from "./legacy-path";
import { EvaluationWorkspaceContext, useNotice, type EvaluationWorkspace } from "./workspace";

/** The same tab without the selection it was showing. */
function clearedPath(pathname: string): string {
  if (pathname === NEW_CASE_PATH || matchPath(`${DATASETS_PATH}/:datasetId/*`, pathname)?.params.datasetId && pathname !== `${DATASETS_PATH}/import`) return DATASETS_PATH;
  if (matchPath(`${EXPERIMENTS_PATH}/:experimentId`, pathname) && pathname !== `${EXPERIMENTS_PATH}/repeats`) return EXPERIMENTS_PATH;
  return pathname;
}

/** Tabs whose first screen is reached from the sidebar or a bookmark. Loading one leaves focus where the browser put it. */
const ENTRY_PATHS = [EVALUATIONS_PATH, DATASETS_PATH, EXPERIMENTS_PATH, CONVERSATIONS_PATH, LIVE_PATH, REPORTS_PATH];

export function EvaluationsLayout() {
  const location = useLocation(), navigate = useNavigate(), arrival = useNavigationType();
  const queryClient = useQueryClient();
  const [workspace, setWorkspace] = useState({ key: 0, clearedAt: "" });
  const generation = useRef(0), mounted = useRef(true), page = useRef<HTMLDivElement>(null);
  const { notice, notify, clear: clearNotice } = useNotice();
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useRunPhantomEvent("clear", () => {
    // Invalidate late mutation callbacks synchronously, before React resets every open draft.
    generation.current++;
    for (const scope of ["evaluations", "evaluation-response-spans", "evidence"]) queryClient.removeQueries({ queryKey: [scope] });
    clearNotice();
    void navigate(clearedPath(location.pathname), { replace: true, state: { keepControlFocus: true } });
    setWorkspace({ key: generation.current, clearedAt: location.key });
  });

  const focused = useRef<string | null>(null);
  useEffect(() => {
    const first = focused.current === null;
    if (focused.current === location.pathname) return;
    focused.current = location.pathname;
    if (location.state?.keepControlFocus || first && arrival === NavigationType.Pop && ENTRY_PATHS.includes(location.pathname)
      || first && location.pathname === EVALUATIONS_PATH) return;
    const scroller = page.current?.closest("[data-workspace-route]");
    if (scroller) scroller.scrollTop = 0;
    const frame = requestAnimationFrame(() => {
      // A page may already have moved focus to the exact case or field its link names.
      if (page.current?.contains(document.activeElement)) return;
      const heading = page.current?.querySelector<HTMLElement>("h1");
      if (!heading) return;
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [arrival, location.pathname, location.state]);

  const value = useMemo<EvaluationWorkspace>(() => ({
    isCurrent: () => mounted.current && generation.current === workspace.key, notify, notice,
  }), [workspace.key, notify, notice]);
  // A scenario script is the user's own work, so a clear must not remount it. It drops its captured data itself.
  const keepsWork = location.pathname === CONVERSATIONS_PATH;
  return <EvaluationWorkspaceContext.Provider value={value}>
    <EvaluationNavigation />
    <ReviewDraftsProvider>
      <div ref={page} className="evaluation-page">
        {/* Router replacements can lag a render. Never seed a fresh form from the old URL. */}
        {(keepsWork || location.key !== workspace.clearedAt) && <Outlet key={keepsWork ? "conversations" : workspace.key} />}
      </div>
    </ReviewDraftsProvider>
  </EvaluationWorkspaceContext.Provider>;
}
