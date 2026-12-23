import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { NavigationType, useLocation, useNavigationType } from "react-router-dom";

const RESTORE_WINDOW_MS = 2000;

/** Offsets by history entry. Like the history itself, they last until the tab reloads. */
const positions = new Map<string, number>();
/** The entry that Back or Forward returned to an offset, so a page does not also move to what its link names. */
let returnedTo: string | null = null;

/**
 * Starts each new page at its top and returns Back to where the reader was.
 *
 * `use-scroll-restoration` fits a pane that belongs to one page. This one is for pages that share the app's scroller:
 * a shorter page clamps that scroller as it renders, so an offset read on the way out would already be wrong. The
 * layout effect moves the listener to the new entry before the clamp's scroll event arrives.
 */
export function useRouteScroll(page: RefObject<HTMLElement | null>): void {
  const { key, pathname, state } = useLocation(), arrival = useNavigationType();
  const shown = useRef<string | null>(null);
  const keepsPlace = !!state?.keepControlFocus;
  useLayoutEffect(() => {
    const scroller = page.current?.closest("[data-workspace-route]");
    if (!scroller) return;
    const record = () => { positions.set(key, scroller.scrollTop); };
    let frame = 0;
    if (shown.current === pathname) record();
    else {
      const saved = arrival === NavigationType.Pop ? positions.get(key) : undefined;
      if (saved !== undefined) returnedTo = key;
      if (arrival === NavigationType.Pop || !keepsPlace) scroller.scrollTop = 0;
      if (saved) {
        const deadline = performance.now() + RESTORE_WINDOW_MS;
        // Results load after the page, so wait until it is tall enough. Stop if the reader scrolls first.
        const restore = () => {
          if (scroller.scrollTop) return;
          if (scroller.scrollHeight - scroller.clientHeight >= saved) scroller.scrollTop = saved;
          else if (performance.now() < deadline) frame = requestAnimationFrame(restore);
        };
        restore();
      }
    }
    shown.current = pathname;
    scroller.addEventListener("scroll", record, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", record);
    };
  }, [arrival, key, keepsPlace, page, pathname]);
}

/** Whether Back or Forward has just put this page where the reader left it. */
export function useReturnedToPlace(): () => boolean {
  const { key } = useLocation();
  return useCallback(() => returnedTo === key, [key]);
}
