import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useQueries } from "@tanstack/react-query";
import { ChevronDown, Columns3, Search, SlidersHorizontal, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { fieldClassName } from "@/components/ui/input";
import {
  RUNS_TABLE_COLUMNS,
  RUNS_TABLE_REQUIRED_COLUMNS,
  RUNS_VIEW_STATUSES,
  filtersToSearchParams,
  hasActiveFilters,
  runsListQuery,
  type RunsTableColumn,
  type RunsViewFilters,
  type RunsViewStatus,
  type RunsViewWindow,
} from "../../../src/saved-views-protocol";
import { listRunsPage } from "../api/runs";
import { COLUMN_META, type RunsDensity } from "./table-model";
import { ToolbarPanel, chip, chipIdle, chipOn, panelRow } from "./ToolbarPanel";

export const STATUS_FILTER_LABELS: Record<RunsViewStatus, { label: string; title: string }> = {
  running: { label: "Running", title: "Not finished yet: spans arrived in the last 10 minutes" },
  completed: { label: "Completed", title: "Finished with no errors" },
  completed_with_errors: { label: "With errors", title: "Finished, but at least one step ended in an error" },
  failed: { label: "Failed", title: "The run itself ended in an error, or its replay failed" },
  interrupted: { label: "Interrupted", title: "No spans for 10 minutes and the run never recorded its end" },
  cancelled: { label: "Cancelled", title: "The replay was cancelled before it finished" },
  unknown: { label: "Unknown", title: "No spans were recorded, or the capture cannot show whether the run finished" },
};

export const WINDOW_LABELS: Record<RunsViewWindow | "all", string> = { "1h": "Last hour", "24h": "Last 24 hours", "7d": "Last 7 days", "30d": "Last 30 days", all: "All time" };

const SEARCH_DEBOUNCE_MS = 250, COUNT_REFRESH_MS = 5_000;
const selectClass = cn(fieldClassName, "rp-select h-8 w-auto min-w-[96px] max-w-[140px] cursor-pointer text-ellipsis py-0 pl-2.5 pr-8 text-[12px]");

export interface RunsToolbarProps {
  filters: RunsViewFilters;
  agents: readonly string[];
  models: readonly string[];
  compact: boolean;
  /** The filters get a line of their own, below a saved view's name and actions. */
  ownRow?: boolean;
  searchRef: React.RefObject<HTMLInputElement | null>;
  /** Applies a change on top of the latest filters, so quick successive edits do not undo each other. */
  onChange: (patch: Partial<RunsViewFilters>) => void;
  onClear: () => void;
  /** Enter was pressed on this text, which `onChange` has already received. Null once the text is edited again. */
  onSubmit: (text: string | null) => void;
  /** Actions that share the search row on a small screen. */
  trailing?: ReactNode;
}

export function RunsToolbar(props: RunsToolbarProps) {
  const { filters, agents, models, compact } = props;
  const [search, setSearch] = useState(filters.q ?? "");
  const lastSent = useRef(filters.q ?? "");
  useEffect(() => {
    if ((filters.q ?? "") !== lastSent.current) { lastSent.current = filters.q ?? ""; setSearch(filters.q ?? ""); }
  }, [filters.q]);
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  useEffect(() => {
    if (search.trim() === (lastSent.current ?? "").trim()) return;
    const timer = window.setTimeout(() => {
      lastSent.current = search.trim();
      onChangeRef.current({ q: search.trim() || undefined });
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [search]);

  const windowValue: RunsViewWindow | "all" | "custom" = filters.window ?? (filters.since !== undefined || filters.until !== undefined ? "custom" : "all");
  const agentOptions = filters.agent && !agents.includes(filters.agent) ? [filters.agent, ...agents] : agents;
  const modelOptions = filters.model && !models.includes(filters.model) ? [filters.model, ...models] : models;
  const active = hasActiveFilters(filters);
  const activeCount = (filters.status?.length ? 1 : 0) + (filters.agent ? 1 : 0) + (filters.model ? 1 : 0) + (windowValue !== "all" ? 1 : 0);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const panelId = useId();

  return (
    <div className={cn("flex min-w-0 flex-1 flex-wrap items-center gap-2", (compact || props.ownRow) && "basis-full", props.ownRow && !compact && "order-last")} role="search" aria-label="Filter runs">
      <div className={cn("relative", compact ? "min-w-[140px] flex-1" : "min-w-[132px] max-w-[260px] flex-1")}>
        <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-rp-ink-faint" />
        <input
          ref={props.searchRef}
          type="text"
          aria-label="Search runs"
          placeholder="Search runs..."
          value={search}
          onChange={event => { setSearch(event.target.value); props.onSubmit(null); }}
          onKeyDown={event => {
            if (event.key === "Escape" && search) { event.preventDefault(); event.stopPropagation(); setSearch(""); }
            if (event.key === "Enter" && !event.nativeEvent.isComposing) { lastSent.current = search.trim(); props.onChange({ q: search.trim() || undefined }); props.onSubmit(search.trim()); }
          }}
          className={cn(fieldClassName, "h-8 pl-8 pr-9 text-[13px]")}
        />
        {search ? (
          <button type="button" aria-label="Clear run search" onClick={() => setSearch("")}
            className="absolute right-1 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-control text-rp-ink-muted hover:bg-rp-row-hover hover:text-rp-ink">
            <X aria-hidden="true" className="size-3.5" />
          </button>
        ) : (
          <kbd aria-hidden="true" className="rp-kbd pointer-events-none absolute right-2 top-1/2 -translate-y-1/2">/</kbd>
        )}
      </div>

      {compact && (
        <button type="button" aria-expanded={filtersOpen} aria-controls={panelId} onClick={() => setFiltersOpen(value => !value)}
          className={cn(chip, filtersOpen || activeCount > 0 ? chipOn : chipIdle)}>
          <SlidersHorizontal aria-hidden="true" className="size-3.5" />Filters{activeCount > 0 && <span className="font-mono">{activeCount}</span>}
        </button>
      )}
      {compact && <div className="flex items-center gap-2">{props.trailing}</div>}
      <div id={panelId} className={cn("items-center gap-2", compact ? "w-full flex-wrap" : "contents", compact && (filtersOpen ? "flex" : "hidden"))}>
      <StatusMenu filters={filters} onChange={props.onChange} />
      <select aria-label="Agent" className={cn(selectClass, !filters.agent && "text-rp-ink-muted")} value={filters.agent ?? ""}
        onChange={event => props.onChange({ agent: event.target.value || undefined })}>
        <option value="">All agents</option>
        {agentOptions.map(agent => <option key={agent} value={agent}>{agent}</option>)}
      </select>
      <select aria-label="Model" className={cn(selectClass, !filters.model && "text-rp-ink-muted")} value={filters.model ?? ""}
        onChange={event => props.onChange({ model: event.target.value || undefined })}>
        <option value="">All models</option>
        {modelOptions.map(model => <option key={model} value={model}>{model}</option>)}
      </select>
      <select aria-label="Time window" className={cn(selectClass, windowValue === "all" && "text-rp-ink-muted")} value={windowValue}
        onChange={event => {
          const value = event.target.value as RunsViewWindow | "all" | "custom";
          if (value === "custom") return;
          props.onChange({ window: value === "all" ? undefined : value, since: undefined, until: undefined });
        }}>
        {(Object.keys(WINDOW_LABELS) as (RunsViewWindow | "all")[]).map(value => <option key={value} value={value}>{WINDOW_LABELS[value]}</option>)}
        {windowValue === "custom" && <option value="custom">Custom range</option>}
      </select>
      {active && (
        <button type="button" onClick={props.onClear} className="h-8 rounded-control px-2 text-[12px] font-medium text-rp-blue hover:bg-rp-row-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-rp-blue">
          Clear filters
        </button>
      )}
      </div>
    </div>
  );
}

/** What the table shows: how tall its rows are and which columns it has. */
export function DisplayOptions({ columns, narrowHidden = [], onToggle, density, onDensity }: {
  columns: readonly RunsTableColumn[];
  narrowHidden?: readonly RunsTableColumn[];
  onToggle: (column: RunsTableColumn) => void;
  density: RunsDensity;
  onDensity: (density: RunsDensity) => void;
}) {
  const heading = "rp-type-eyebrow px-2 pb-1 pt-1 text-rp-ink-subtle";
  const densityId = useId();
  return (
    <ToolbarPanel name="Table display" align="right" label={<><Columns3 aria-hidden="true" className="size-3.5" /><span data-toolbar-label>Display</span></>}>
      <div role="radiogroup" aria-labelledby={densityId}>
        <p id={densityId} className={heading}>Row height</p>
        {(["comfortable", "compact"] as const).map(value => (
          <label key={value} className={cn(panelRow, "cursor-pointer text-rp-ink hover:bg-rp-row-hover")}>
            <input type="radio" name="runs-density" className="rp-checkbox" checked={density === value} onChange={() => onDensity(value)} />
            {value === "comfortable" ? "Comfortable" : "Compact"}
          </label>
        ))}
      </div>
      <p aria-hidden="true" className={cn(heading, "mt-1 border-t border-rp-line-muted pt-2")}>Columns</p>
      {RUNS_TABLE_COLUMNS.map(column => {
        const required = RUNS_TABLE_REQUIRED_COLUMNS.includes(column);
        return (
          <label key={column} className={cn(panelRow, required ? "text-rp-ink-subtle" : "cursor-pointer text-rp-ink hover:bg-rp-row-hover")}>
            <input type="checkbox" className="rp-checkbox" checked={columns.includes(column)} disabled={required} onChange={() => onToggle(column)} />
            {COLUMN_META[column].label}
            {required && <span className="ml-auto text-[11px]">Always shown</span>}
            {narrowHidden.includes(column) && <span className="ml-auto text-[11px] text-rp-ink-subtle">Needs a wider window</span>}
          </label>
        );
      })}
    </ToolbarPanel>
  );
}

/** Runs per status under the other filters. Read only while the menu is open. */
function useStatusCounts(filters: RunsViewFilters, open: boolean) {
  return useQueries({ queries: RUNS_VIEW_STATUSES.map(status => {
    const query = { ...filters, status: [status] };
    return {
      queryKey: ["runs", "status-count", filtersToSearchParams(query).toString()],
      queryFn: ({ signal }: { signal: AbortSignal }) => listRunsPage({ ...runsListQuery(query, Date.now()), limit: "1" }, signal).then(page => page.total),
      enabled: open, staleTime: 0, refetchInterval: COUNT_REFRESH_MS,
    };
  }) });
}

function StatusMenu({ filters, onChange }: { filters: RunsViewFilters; onChange: RunsToolbarProps["onChange"] }) {
  const [open, setOpen] = useState(false);
  const counts = useStatusCounts(filters, open);
  // The URL follows a moment later. Until then the ticks are kept here, so a quick second one builds on the first.
  const applied = (filters.status ?? []).join(",");
  const [chosen, setChosen] = useState<readonly RunsViewStatus[]>(filters.status ?? []);
  useEffect(() => { setChosen(applied ? applied.split(",") as RunsViewStatus[] : []); }, [applied]);
  const onToggle = (status: RunsViewStatus) => {
    const next = RUNS_VIEW_STATUSES.filter(item => chosen.includes(item) !== (item === status));
    setChosen(next);
    onChange({ status: next.length && next.length < RUNS_VIEW_STATUSES.length ? next : undefined });
  };
  const label = chosen.length === 0 ? "Status" : chosen.length === 1 ? `Status: ${STATUS_FILTER_LABELS[chosen[0]!].label}` : `Status: ${chosen.length} chosen`;
  return (
    <ToolbarPanel name="Status" active={chosen.length > 0} onOpenChange={setOpen}
      label={<>{label}<ChevronDown aria-hidden="true" className="size-3.5 text-rp-ink-subtle" /></>}>
      {RUNS_VIEW_STATUSES.map((status, index) => {
        const { label: name, title } = STATUS_FILTER_LABELS[status], count = counts[index]!;
        return (
          <label key={status} title={title} className={cn(panelRow, "cursor-pointer text-rp-ink hover:bg-rp-row-hover")}>
            <input type="checkbox" aria-label={name} className="rp-checkbox" checked={chosen.includes(status)} onChange={() => onToggle(status)} />
            {name}
            <span className="ml-auto font-mono text-[12px] tabular-nums text-rp-ink-subtle">{count.data !== undefined ? count.data.toLocaleString("en-US") : count.isError ? <span title="This count could not be loaded">?</span> : "…"}</span>
          </label>
        );
      })}
    </ToolbarPanel>
  );
}
