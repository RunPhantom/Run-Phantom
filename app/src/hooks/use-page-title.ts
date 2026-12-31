import { useEffect, useSyncExternalStore } from "react";

let pageName: string | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function setPageName(name: string | null) { pageName = name; for (const listener of listeners) listener(); }

/** What is open on this page, such as a dataset or a run. `PageHeader` does this for its own title. */
export function usePageName(name: string | null | undefined) {
  useEffect(() => {
    if (!name) return;
    setPageName(name);
    return () => setPageName(null);
  }, [name]);
}

/** Once per shell: "Support agent · Evaluations · Run Phantom". */
export function usePageTitle(section: string) {
  const name = useSyncExternalStore(subscribe, () => pageName);
  useEffect(() => { document.title = [name === section ? null : name, section, "Run Phantom"].filter(Boolean).join(" · "); }, [name, section]);
}
