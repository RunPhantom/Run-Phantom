import { useState } from "react";
import { Dialog, DialogContent } from "../ui/dialog";
import { Input } from "../ui/input";
import { findChecks, type CheckOption } from "./check-picker-options";

export function CheckPicker({ open, onOpenChange, onPick, onCloseAutoFocus, description = "Choose what must be true for this case to pass.", without }: {
  /** Options, by `id`, that make no sense where the check is used. */
  without?: readonly string[]; description?: string;
  open: boolean; onOpenChange: (open: boolean) => void; onPick: (option: CheckOption) => void; onCloseAutoFocus: (event: Event) => void }) {
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent title="Add a check" description={description} className="check-picker max-w-xl" onCloseAutoFocus={onCloseAutoFocus}>
      <Options onPick={onPick} without={without} />
    </DialogContent>
  </Dialog>;
}
function Options({ onPick, without }: { onPick: (option: CheckOption) => void; without?: readonly string[] }) {
  const [query, setQuery] = useState("");
  const groups = findChecks(query, without), first = groups[0]?.options[0];
  return <div className="mt-4" onKeyDown={event => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>("input, [data-check-option]")], at = items.indexOf(document.activeElement as HTMLElement);
    const next = items[at + (event.key === "ArrowDown" ? 1 : -1)];
    if (next) { event.preventDefault(); next.focus(); }
  }}>
    <Input type="search" autoFocus aria-label="Search checks" placeholder="Search, for example “twice” or “JSON”" value={query} onChange={event => setQuery(event.target.value)}
      onKeyDown={event => { if (event.key === "Enter" && query.trim() && first) { event.preventDefault(); onPick(first); } }} />
    <div className="check-picker-list">
      {groups.map(group => <section key={group.title} aria-label={group.title}><h3>{group.title}</h3>
        <ul>{group.options.map(option => <li key={option.id}><button type="button" data-check-option={option.id} onClick={() => onPick(option)}><strong>{option.label}</strong><span>{option.hint}</span></button></li>)}</ul></section>)}
      {!groups.length && <p className="evaluation-hint" role="status">No check matches “{query.trim()}”. Try another word.</p>}
    </div>
  </div>;
}
