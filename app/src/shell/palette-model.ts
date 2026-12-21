import { commandDetail, type PaletteCommand } from "./commands";
import { fuzzyMatchEntry } from "./fuzzy";

export const PALETTE_SCOPES = ["All", "Runs", "Pages", "Actions"] as const;
export type PaletteScope = typeof PALETTE_SCOPES[number];
const GROUP_ORDER = ["Current run", "Go to", "Recent runs", "Runs", "Run filters", "Search", "Actions", "Help", "Saved views"];
const RUN_GROUPS = ["Run filters", "Saved views", "Recent runs", "Runs", "Search"];
const MAX_RESULTS = 60;

export interface PaletteRow {
  command: PaletteCommand;
  indices: number[];
  score: number;
}

export interface PaletteSection {
  group: string;
  rows: PaletteRow[];
}

function scopeOf(group: string): PaletteScope {
  if (group === "Go to") return "Pages";
  return RUN_GROUPS.includes(group) ? "Runs" : "Actions";
}

function groupRank(group: string, scope: PaletteScope): number {
  const order = scope === "Runs" ? RUN_GROUPS : GROUP_ORDER;
  const index = order.indexOf(group);
  return index === -1 ? order.length : index;
}

/** Ranks just below a contiguous fuzzy hit, so a run found by its words is not buried under scattered-letter matches. */
const WORD_MATCH_SCORE = 900;

/** True when every whitespace-separated word of the query appears in the text, in any order. */
export function matchesWords(query: string, text: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const haystack = text.toLowerCase();
  return words.length > 0 && words.every(word => haystack.includes(word));
}

export function buildSections(commands: readonly PaletteCommand[], query: string, scope: PaletteScope = "All"): PaletteSection[] {
  const trimmed = query.trim();
  const rows: PaletteRow[] = [];
  for (const command of commands) {
    if (scope !== "All" && scopeOf(command.group) !== scope) continue;
    if (command.when && !command.when()) continue;
    if (!trimmed) { rows.push({ command, indices: [], score: -(command.order ?? 0) }); continue; }
    const detail = commandDetail(command);
    const match = fuzzyMatchEntry(trimmed, command.label, [...(command.keywords ?? []), ...(detail ? [detail] : [])]);
    if (match) rows.push({ command, indices: match.indices, score: match.score });
    else if (command.searchText && matchesWords(trimmed, command.searchText)) rows.push({ command, indices: [], score: WORD_MATCH_SCORE });
  }
  const byGroup = new Map<string, PaletteRow[]>();
  for (const row of rows) {
    const list = byGroup.get(row.command.group) ?? [];
    list.push(row);
    byGroup.set(row.command.group, list);
  }
  const sections = [...byGroup.entries()].map(([group, list]) => ({
    group,
    rows: list.sort((a, b) => b.score - a.score),
  }));
  const isFallback = (section: PaletteSection) => section.group === "Search" ? 1 : 0;
  sections.sort((a, b) => trimmed
    ? isFallback(a) - isFallback(b) || b.rows[0]!.score - a.rows[0]!.score || groupRank(a.group, scope) - groupRank(b.group, scope)
    : groupRank(a.group, scope) - groupRank(b.group, scope));
  // A broad query can fill the menu with saved views alone. Leave the full-search handoff reachable.
  const reserved = trimmed ? byGroup.get("Search")?.length ?? 0 : 0;
  let budget = MAX_RESULTS - reserved;
  return sections.map(section => {
    if (section.group === "Search") budget += reserved;
    const rows = section.rows.slice(0, Math.max(budget, 0));
    budget -= rows.length;
    return { ...section, rows };
  }).filter(section => section.rows.length > 0);
}
