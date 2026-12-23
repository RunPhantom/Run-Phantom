import { useLayoutEffect, useRef } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";

const tabs = [
  { path: "/evaluations", label: "Overview", also: [] },
  { path: "/evaluations/datasets", label: "Datasets", also: ["/evaluations/cases"] },
  { path: "/evaluations/experiments", label: "Experiments", also: ["/evaluations/compare", "/evaluations/judge-trials"] },
  { path: "/evaluations/conversations", label: "Conversations", also: [] },
  { path: "/evaluations/live", label: "Live checks", also: [] },
  { path: "/evaluations/reports", label: "Reports", also: [] },
] as const;
const within = (pathname: string, path: string) => pathname === path || pathname.startsWith(`${path}/`);

/** Sub-navigation for the Evaluations pages only; Review queues and Prompts live in the sidebar. */
export function EvaluationNavigation() {
  const { pathname } = useLocation();
  const row = useRef<HTMLDivElement>(null);
  const active = tabs.find(tab => tab.path === "/evaluations" ? pathname === tab.path : [tab.path, ...tab.also].some(path => within(pathname, path)));
  // scrollIntoView would also scroll the page around the tabs.
  function center(tab: HTMLElement | null | undefined) {
    if (row.current && tab) row.current.scrollLeft = tab.offsetLeft - (row.current.clientWidth - tab.offsetWidth) / 2;
  }
  useLayoutEffect(() => center(row.current?.querySelector<HTMLElement>('[aria-current="page"]')), [active]);
  return <nav aria-label="Evaluation workspaces" className="evaluation-navigation">
    <div ref={row} className="evaluation-navigation-primary">
      {tabs.map(tab => <Link key={tab.path} to={tab.path} onFocus={event => { if (event.currentTarget.matches(":focus-visible")) center(event.currentTarget); }} aria-current={active === tab ? "page" : undefined}>{tab.label}</Link>)}
    </div>
  </nav>;
}

/** Both report pages describe the same attachment, so moving between them keeps the query. */
export function ReportNavigation() {
  const { search } = useLocation();
  return <nav aria-label="Reports" className="evaluation-subnavigation">
    <NavLink end to={{ pathname: "/evaluations/reports", search }}>External reports</NavLink>
    <NavLink to={{ pathname: "/evaluations/reports/findings", search }}>Compare findings</NavLink>
  </nav>;
}
