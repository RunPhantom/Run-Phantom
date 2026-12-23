const CLICK_AFTER_TOUCH_MS = 300;

/**
 * Call when a press outside a menu closes it. The click that follows must not also open the run under the pointer.
 * Another row's menu button still works.
 */
export function keepClickFromRuns(target: EventTarget | null): void {
  if (!(target instanceof Element) || !target.closest("[role=grid], [data-run-cards]") || target.closest(".rp-row-menu")) return;
  const swallow = (event: Event) => { event.preventDefault(); event.stopPropagation(); };
  document.addEventListener("click", swallow, { capture: true, once: true });
  // On a touch screen the click comes a moment after the finger is lifted, and not at all after a scroll.
  const release = (event: Event) => { window.setTimeout(() => document.removeEventListener("click", swallow, true), event.type === "pointerup" ? CLICK_AFTER_TOUCH_MS : 0); };
  document.addEventListener("pointerup", release, { once: true });
  document.addEventListener("pointercancel", release, { once: true });
}
