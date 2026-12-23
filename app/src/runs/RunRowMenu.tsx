import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, Copy, FlaskConical, ListChecks } from "lucide-react";
import type { RunListRow } from "../api/runs";
import { runDisplayName } from "../utils/helpers";
import { keepClickFromRuns } from "./dismiss-click";
import { runPath } from "../utils/navigation";

const item = "flex min-h-8 w-full items-center gap-2 rounded-sm px-3 py-1.5 text-left text-13 text-rp-ink transition-colors duration-fast hover:bg-rp-row-hover focus-visible:bg-rp-row-hover focus-visible:outline-none [@media(pointer:coarse)]:min-h-11 [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-rp-ink-subtle";
const GAP_PX = 4;

const rowMenuButton = (id: string) => document.querySelector<HTMLElement>(`[role="row"][data-run-id="${CSS.escape(id)}"] .rp-row-menu`);

/** The actions of one row in the Runs table. It is fixed to the viewport, because the table clips what overflows it. */
export function RunRowMenu({ row, shortId, onClose, announce }: {
  row: RunListRow;
  shortId: string;
  /** `refocus` is false when the reader has already moved on, for example by clicking elsewhere. */
  onClose: (refocus: boolean) => void;
  announce: (message: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const close = useRef(onClose);
  close.current = onClose;

  const place = useRef(() => undefined as void);
  place.current = () => {
    // Looked up each time, because the list can move or drop the row while the menu is open.
    const anchor = rowMenuButton(row.id);
    if (!anchor) { close.current(true); return; }
    const menu = ref.current!.getBoundingClientRect(), from = anchor.getBoundingClientRect(), list = anchor.closest("[role=grid]")?.parentElement?.getBoundingClientRect();
    // A menu whose row was scrolled out of sight belongs to nothing on screen.
    if (list && (from.bottom < list.top || from.top > list.bottom)) { close.current(true); return; }
    const below = from.bottom + GAP_PX;
    const next = {
      top: below + menu.height <= window.innerHeight ? below : Math.max(GAP_PX, from.top - GAP_PX - menu.height),
      left: Math.max(GAP_PX, Math.min(from.right - menu.width, window.innerWidth - menu.width - GAP_PX)),
    };
    setPosition(previous => previous && previous.top === next.top && previous.left === next.left ? previous : next);
  };
  useLayoutEffect(() => { place.current(); });
  const placed = position !== null;
  useEffect(() => {
    if (placed) ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [placed]);
  useEffect(() => {
    // The button that opened the menu closes it itself.
    // Another row's button switches the menu with its click. Closing now would let the waiting runs in and move that button away.
    const away = (event: Event) => { if (event.target instanceof Element && event.target.closest(".rp-row-menu")) return; if (event.target instanceof Node && !ref.current?.contains(event.target) && !rowMenuButton(row.id)?.contains(event.target)) { close.current(false); keepClickFromRuns(event.target); } };
    const follow = () => place.current();
    document.addEventListener("pointerdown", away);
    document.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
    };
  }, [row.id]);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" || event.key === "Tab") { event.preventDefault(); event.stopPropagation(); onClose(true); return; }
    // A plain letter is a shortcut of the list behind the menu.
    if (!event.metaKey && !event.ctrlKey) event.stopPropagation();
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')], index = items.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  };

  const copyId = async () => {
    try { await navigator.clipboard.writeText(row.id); announce(`Copied run ID ${row.id}`); }
    catch { announce(`Could not copy. The run ID is ${row.id}`); }
    onClose(true);
  };
  const id = encodeURIComponent(row.id);

  return (
    <div ref={ref} role="menu" tabIndex={-1} aria-label={`Actions for ${runDisplayName(row)} ${shortId}`} onKeyDown={onKeyDown}
      className="rp-pop fixed z-50 w-[232px] rounded-md border border-rp-line bg-rp-surface p-1 shadow-e3"
      style={position ?? { top: 0, left: 0, visibility: "hidden" }}>
      <p aria-hidden="true" className="flex items-baseline gap-2 px-3 pb-1 pt-1.5 text-[12px] text-rp-ink-muted"><span className="truncate">{runDisplayName(row)}</span><span className="ml-auto max-w-[9ch] shrink-0 truncate font-mono text-[11px]">{shortId}</span></p>
      <Link role="menuitem" tabIndex={-1} className={item} to={runPath(row.id)}><ArrowUpRight aria-hidden="true" />Open run</Link>
      <Link role="menuitem" tabIndex={-1} className={item} to={`/evaluations/cases/new?runId=${id}`}><FlaskConical aria-hidden="true" />Create regression case</Link>
      <Link role="menuitem" tabIndex={-1} className={item} to={`/review-queues?runId=${id}`}><ListChecks aria-hidden="true" />Send to review</Link>
      <button type="button" role="menuitem" tabIndex={-1} className={item} onClick={() => void copyId()}>
        <Copy aria-hidden="true" />Copy run ID
      </button>
    </div>
  );
}
