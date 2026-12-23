import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { keepClickFromRuns } from "./dismiss-click";

export const chip = "inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-control border px-2.5 text-[12px] font-medium transition-[background-color,border-color,color] duration-fast ease-out focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-rp-blue [@media(pointer:coarse)]:min-h-11";
export const chipIdle = "border-rp-line bg-rp-surface text-rp-ink-soft hover:border-rp-wash-border hover:bg-rp-wash hover:text-rp-ink";
export const chipOn = "border-rp-wash-border bg-rp-wash text-rp-blue";
export const panelRow = "flex min-h-8 items-center gap-2 rounded-control px-2 text-[13px] [@media(pointer:coarse)]:min-h-11";

/** A toolbar button that opens a small panel of choices. Escape and focus leaving the panel close it. */
export function ToolbarPanel({ label, name, active, align = "left", className, onOpenChange, children }: {
  label: ReactNode;
  /** Names the group of choices for assistive technology. */
  name: string;
  /** The button is highlighted because a choice in the panel is in effect. */
  active?: boolean;
  align?: "left" | "right";
  className?: string;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const changed = useRef(onOpenChange);
  changed.current = onOpenChange;
  const change = (next: boolean) => { setOpen(next); changed.current?.(next); };
  const changeRef = useRef(change);
  changeRef.current = change;
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) { changeRef.current(false); keepClickFromRuns(event.target); } };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); changeRef.current(false); trigger.current?.focus(); }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey, true);
    root.current?.querySelector<HTMLInputElement>("fieldset input:not(:disabled)")?.focus();
    return () => { document.removeEventListener("pointerdown", onPointer); document.removeEventListener("keydown", onKey, true); };
  }, [open]);
  return (
    <div ref={root} className="relative">
      <button ref={trigger} type="button" aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={() => change(!open)}
        className={cn(chip, open || active ? chipOn : chipIdle)}>{label}</button>
      {open && (
        <fieldset id={panelId} className={cn("absolute top-full z-30 mt-1 w-60 rounded-md border border-rp-line bg-rp-surface p-2 shadow-e3", align === "right" ? "right-0" : "left-0", className)}
          onBlur={event => {
            const next = event.relatedTarget as Node | null;
            // Pressing the words of a choice moves focus to whatever holds this panel, before the click arrives.
            if (next && next !== trigger.current && !event.currentTarget.contains(next) && !next.contains(event.currentTarget)) change(false);
          }}>
          <legend className="sr-only">{name}</legend>
          {children}
        </fieldset>
      )}
    </div>
  );
}
