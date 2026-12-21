import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { CircleX, Keyboard, ListTree, Search, X } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { cn } from "@/lib/utils";
import { commandDetail, commandStatus, useCommands, type CommandContext, type PaletteCommand, type PaletteStatus } from "./commands";
import { buildSections, PALETTE_SCOPES, type PaletteScope } from "./palette-model";
import { matchingRunCommands } from "./run-commands";
import { useRecentRuns, useRuns } from "../hooks/use-runs";
import { plural, uniqueRunIdPrefixes } from "../utils/helpers";
import { closeOverlay, openShortcutSheet, restoreOverlayFocus, useShellOverlay } from "./overlays";
import { formatKeys, isMacPlatform } from "./keyboard";

function Highlighted({ text, indices }: { text: string; indices: number[] }): ReactNode {
  if (indices.length === 0) return text;
  // fuzzyScore returns UTF-16 indices (indexOf), so iterate code units, not code points.
  const marks = new Set(indices);
  const parts: ReactNode[] = [];
  let buffer = "";
  let marked = false;
  const flush = (key: number) => {
    if (!buffer) return;
    parts.push(marked ? <mark key={key} className="bg-transparent font-semibold text-rp-ink">{buffer}</mark> : <span key={key}>{buffer}</span>);
    buffer = "";
  };
  for (let index = 0; index < text.length; index += 1) {
    const isMark = marks.has(index);
    if (isMark !== marked) { flush(index); marked = isMark; }
    buffer += text[index];
  }
  flush(text.length);
  return parts;
}

const DETAIL_REFRESH_MS = 30_000;
/** A palette opened again within this window reuses the recent-runs page instead of reading it again. */
const RECENT_RUNS_FRESH_MS = 10_000;

const STATUS_DOTS: Record<PaletteStatus["tone"], string> = {
  ok: "bg-rp-ink-faint",
  warning: "bg-rp-mark-warning",
  error: "bg-rp-mark-danger",
  live: "bg-rp-mark-success pulse-dot",
  cancelled: "border border-rp-ink-subtle bg-transparent",
  unknown: "border border-rp-ink-faint bg-transparent",
};

const shortenQuery = (text: string) => text.length > 48 ? `${text.slice(0, 47)}…` : text;

/** Free-text search hands off to the Search page, which runs the query server-side. */
function searchCommands(query: string): PaletteCommand[] {
  const text = query.trim();
  if (!text) return [];
  const quoted = shortenQuery(text);
  return [
    { id: "search:runs", group: "Search", label: `Search runs for “${quoted}”`, keywords: [text], icon: Search, order: 0,
      run: ({ navigate }) => navigate(`/search?${new URLSearchParams({ q: text })}`) },
    { id: "search:steps", group: "Search", label: `Search steps for “${quoted}”`, keywords: [text], icon: ListTree, order: 1,
      run: ({ navigate }) => navigate(`/search?${new URLSearchParams({ q: text, resource: "span-hits" })}`) },
  ];
}

export function CommandPalette() {
  const open = useShellOverlay() === "palette";
  return (
    <DialogPrimitive.Root open={open} onOpenChange={next => { if (!next) closeOverlay(); }}>
      {open && <PaletteBody />}
    </DialogPrimitive.Root>
  );
}

function PaletteBody() {
  const navigate = useNavigate();
  const commands = useCommands();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<PaletteScope>("All");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const recent = useRecentRuns({ staleTime: RECENT_RUNS_FRESH_MS });
  const searchRuns = (scope === "All" || scope === "Runs") && !!query.trim();
  const searchOlder = searchRuns && (recent.isError || !!recent.data?.hasMore);
  const runs = useRuns(searchOlder);
  const searching = searchRuns && (recent.isLoading || (searchOlder && runs.isLoading));
  const baseId = useId();
  const mac = useMemo(isMacPlatform, []);
  const [, setTick] = useState(0);

  useEffect(() => {
    const timer = window.setInterval(() => setTick(tick => tick + 1), DETAIL_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, []);

  const olderRuns = useMemo(() => {
    if (!searchOlder) return [];
    const recentIds = new Set(commands.flatMap(command => command.runId ? [command.runId] : []));
    return matchingRunCommands(runs.data, query, recentIds);
  }, [commands, query, runs.data, searchOlder]);
  const sections = buildSections([...commands, ...olderRuns, ...searchCommands(query)], query, scope);
  const flat = sections.flatMap(section => section.rows);
  const prefixes = uniqueRunIdPrefixes(flat.flatMap(row => row.command.runId ? [row.command.runId] : []));
  const matchCount = flat.filter(row => row.command.group !== "Search").length;
  const nothingMatches = matchCount === 0;
  // New runs can move every row. Keep a deliberate selection on its original command.
  const activeIndex = activeId === null ? 0 : flat.findIndex(row => row.command.id === activeId);
  const active = flat[activeIndex];
  const optionId = (command: PaletteCommand) => `${baseId}-option-${command.id}`;

  useEffect(() => {
    if (!active) return;
    document.getElementById(optionId(active.command))?.scrollIntoView({ block: "nearest" });
  }, [active?.command.id, activeIndex]); // eslint-disable-line react-hooks/exhaustive-deps

  function filter(next: string, group = scope) {
    setQuery(next);
    setScope(group);
    setActiveId(null);
    setAnnouncement("");
    input.current?.focus();
  }

  const context: CommandContext = {
    navigate,
    close: closeOverlay,
    announce: message => setAnnouncement(message),
  };

  async function runCommand(command: PaletteCommand) {
    if (!command.keepOpen) closeOverlay();
    try {
      await command.run(context);
    } catch (error) {
      setAnnouncement(error instanceof Error && error.message ? error.message : `${command.label} failed.`);
    }
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    const count = flat.length;
    if (event.key === "ArrowDown" || (event.ctrlKey && event.key === "n")) {
      event.preventDefault();
      if (count) setActiveId(flat[(activeIndex + 1) % count]!.command.id);
    } else if (event.key === "ArrowUp" || (event.ctrlKey && event.key === "p")) {
      event.preventDefault();
      if (count) setActiveId(flat[activeIndex <= 0 ? count - 1 : activeIndex - 1]!.command.id);
    } else if (event.key === "Home" && count) {
      event.preventDefault();
      setActiveId(flat[0]!.command.id);
    } else if (event.key === "End" && count) {
      event.preventDefault();
      setActiveId(flat[count - 1]!.command.id);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (active) void runCommand(active.command);
    } else if (event.key.toLowerCase() === "k" && (mac ? event.metaKey : event.ctrlKey)) {
      event.preventDefault();
      closeOverlay();
    }
  }

  const empty = scope === "Pages" || scope === "Actions" ? `No ${scope.toLowerCase()} match.`
    : !query.trim() ? "No commands available."
    : `No ${scope === "Runs" ? "recent runs or saved views" : "pages, commands or recent runs"} match “${shortenQuery(query.trim())}”. Search below looks through every run and step.`;
  const control = "flex size-11 shrink-0 items-center justify-center rounded-sm text-rp-ink-subtle hover:bg-rp-row-hover hover:text-rp-ink";
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-[color:var(--rp-scrim-soft)] data-[state=open]:animate-in data-[state=open]:fade-in-0 motion-reduce:!animate-none" />
      <DialogPrimitive.Content
        aria-describedby={undefined}
        onCloseAutoFocus={restoreOverlayFocus}
        data-command-palette
        className="fixed inset-x-0 top-[6dvh] z-50 mx-auto flex max-h-[min(680px,88dvh)] w-[min(640px,calc(100vw-24px))] flex-col overflow-hidden rounded-lg border border-rp-line bg-rp-surface shadow-e4 animate-fade-rise motion-reduce:animate-none sm:top-[12dvh] sm:max-h-[min(680px,80dvh)]"
      >
        <DialogPrimitive.Title className="sr-only">Command palette</DialogPrimitive.Title>
        <div className="group flex shrink-0 items-center border-b border-rp-line pl-3 pr-1 sm:pl-5 sm:pr-2">
          <Search aria-hidden="true" className="mr-2 size-4 shrink-0 text-rp-ink-subtle group-focus-within:text-rp-blue sm:mr-3" />
          <input
            ref={input}
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-controls={`${baseId}-listbox`}
            aria-activedescendant={active ? optionId(active.command) : undefined}
            aria-autocomplete="list"
            aria-label="Search runs, steps, commands"
            placeholder={scope === "All" ? "Search or run a command" : `Search ${scope.toLowerCase()}`}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            enterKeyHint="go"
            value={query}
            onChange={event => filter(event.target.value)}
            onKeyDown={onKeyDown}
            className="h-12 min-w-0 flex-1 bg-transparent text-base text-rp-ink outline-none placeholder:text-rp-ink-subtle focus-visible:!outline-none sm:text-[14px]"
          />
          {query && <button type="button" aria-label="Clear search" className={control} onClick={() => filter("")}>
            <CircleX aria-hidden="true" className="size-4" />
          </button>}
          <DialogPrimitive.Close aria-label="Close command palette" className={control}>
            <X aria-hidden="true" className="size-5 sm:hidden" />
            <kbd aria-hidden="true" className="rp-kbd hidden sm:inline-flex">Esc</kbd>
          </DialogPrimitive.Close>
        </div>
        <div className="flex shrink-0 items-center justify-between border-b border-rp-line px-1 sm:px-2">
          <div role="group" aria-label="Filter commands" className="flex flex-1 sm:flex-initial">
            {PALETTE_SCOPES.map(group => (
              <button type="button" key={group} aria-pressed={group === scope} onClick={() => filter(query, group)}
                className={cn("min-h-11 min-w-11 flex-1 px-2 text-[13px] font-medium transition-colors duration-fast motion-reduce:transition-none sm:px-4",
                  group === scope ? "text-rp-blue shadow-[inset_0_-2px_0_var(--rp-blue)]" : "text-rp-ink-muted hover:bg-rp-row-hover hover:text-rp-ink")}>
                {group}
              </button>
            ))}
          </div>
          <p role="status" aria-live="polite" className="sr-only font-mono text-[12px] text-rp-ink-subtle sm:not-sr-only sm:mr-3">
            {searching ? "Searching runs…" : nothingMatches ? "No matches" : plural(matchCount, "result")}
          </p>
        </div>
        {nothingMatches && <p className="px-5 pt-4 text-[13px] text-rp-ink-muted [overflow-wrap:anywhere]">
          {searching ? "Checking older runs…" : empty}
        </p>}
        <div id={`${baseId}-listbox`} role="listbox" aria-label="Commands" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2">
          {sections.map(section => {
            const headingId = `${baseId}-group-${section.group.replace(/\W+/g, "-")}`;
            return (
              <div key={section.group} role="group" aria-labelledby={headingId} className="pb-1">
                <div id={headingId} role="presentation" className="rp-eyebrow px-3 pb-1 pt-2 text-rp-ink-subtle">{section.group}</div>
                {section.rows.map(row => {
                  const { command } = row;
                  const selected = active?.command.id === command.id;
                  const Icon = command.icon;
                  const status = commandStatus(command);
                  const detail = commandDetail(command);
                  const prefix = command.runId ? prefixes.get(command.runId) : undefined;
                  return (
                    <div
                      key={command.id}
                      id={optionId(command)}
                      role="option"
                      aria-selected={selected}
                      onMouseMove={() => { if (!selected) setActiveId(command.id); }}
                      onClick={() => void runCommand(command)}
                      className={cn(
                        "flex min-h-11 cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-[13px] text-rp-ink sm:gap-3 sm:px-3 [@media(pointer:fine)]:min-h-9",
                        selected ? "bg-rp-wash shadow-[inset_2px_0_0_var(--rp-accent)]" : "",
                      )}
                    >
                      {status ? (
                        <span aria-hidden="true" className={cn("mx-1 size-2 shrink-0 rounded-full", STATUS_DOTS[status.tone])} />
                      ) : Icon ? (
                        <Icon aria-hidden="true" className="size-4 shrink-0 text-rp-ink-subtle" />
                      ) : (
                        <span aria-hidden="true" className="size-4 shrink-0" />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="flex items-baseline gap-2">
                          <span className="truncate"><Highlighted text={command.label} indices={row.indices} /></span>
                          {prefix && <span className="shrink-0 font-mono text-[12px] text-rp-ink-subtle" title={command.runId}>
                            {prefix.length > 10 ? `…${prefix.slice(-8)}` : prefix}
                          </span>}
                        </span>
                        {status && <span className={cn("block text-[12px]", status.tone === "warning" ? "text-rp-warning" : status.tone === "error" ? "text-rp-danger" : "text-rp-ink-muted")}>
                          {status.label}
                        </span>}
                      </span>
                      {detail && <span className="max-w-[32%] shrink-0 truncate font-mono text-[12px] text-rp-ink-subtle sm:max-w-[45%]">{detail}</span>}
                      {command.shortcut && <kbd aria-hidden="true" className="rp-kbd shrink-0">{formatKeys(command.shortcut, mac)}</kbd>}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
        <div className={cn("shrink-0 items-center justify-between gap-3 border-t border-rp-line px-4 py-2 text-[12px] text-rp-ink-subtle", announcement ? "flex" : "hidden sm:flex")}>
          <p role="status" aria-live="polite" className={cn("min-w-0 text-rp-ink [overflow-wrap:anywhere]", !announcement && "sr-only")}>{announcement}</p>
          {!announcement && <button type="button" onClick={openShortcutSheet} className="flex min-h-7 items-center gap-2 rounded-sm text-rp-ink-muted hover:text-rp-blue">
            <Keyboard aria-hidden="true" className="size-4" />Keyboard shortcuts
          </button>}
          <p aria-hidden="true" className="hidden shrink-0 items-center gap-1.5 sm:flex">
            <kbd className="rp-kbd">↑</kbd><kbd className="rp-kbd">↓</kbd> move
            <kbd className="rp-kbd ml-2">↵</kbd> select
          </p>
        </div>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}
