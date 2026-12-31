import { useMemo } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Activity, Cable, CircleAlert, Contrast, GitCompare, Keyboard, Link2, PanelLeft, Paperclip, PlayCircle, Settings, type LucideIcon } from "lucide-react";
import { useSidebar } from "@/components/ui/sidebar";
import { replayDemoTraces } from "../api/demo-traces";
import { RECENT_RUNS_KEY, RUNS_KEY, useRecentRuns } from "../hooks/use-runs";
import { runPath } from "../utils/navigation";
import { runsLink } from "../pages/overview/home-model";
import { runCommand } from "./run-commands";
import type { Run } from "../utils/types";
import type { RunListPage } from "../api/runs";
import { usePageTitle } from "../hooks/use-page-title";
import { CONNECT_NAV, NAV_ITEMS, SETTINGS_NAV, sectionLabel } from "./navigation";
import { useRegisterCommands, useRegisterShortcuts, type PaletteCommand, type ShortcutDefinition } from "./commands";
import { openCommandPalette, openShortcutSheet, paletteSession } from "./overlays";
import { setThemePreference, toggleTheme } from "./theme";
import { readOtlpEndpoint } from "./otlp";
import { useRunListSync } from "./use-run-list-sync";

let sampleLoad: Promise<string[]> | null = null;

/** Registers the shell's own palette commands and global shortcuts, and names the browser tab. Render inside SidebarProvider. */
export function ShellCommands() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { toggleSidebar } = useSidebar();
  useRunListSync();
  usePageTitle(sectionLabel(useLocation().pathname));
  const recent = useRecentRuns().data?.runs ?? [];
  const recentKey = recent.map(run => `${run.id}:${run.last_updated_at}:${run.error_count ?? 0}:${run.display_name ?? ""}`).join("|");

  const goTo = useMemo<PaletteCommand[]>(() => NAV_ITEMS.map((item, index) => ({
    id: `go:${item.id}`,
    group: "Go to",
    label: item.label,
    keywords: [item.path, ...(item.keywords ?? [])],
    icon: item.icon,
    shortcut: item.shortcut,
    order: index,
    run: ({ navigate: go }) => go(item.path),
  })), []);
  useRegisterCommands(goTo, [goTo]);

  const latest = (run: Run): Run => queryClient.getQueryData<RunListPage>(RECENT_RUNS_KEY)?.runs.find(row => row.id === run.id) ?? run;
  const recentCommands = recent.map((run, index) => runCommand(run, "Recent runs", index, latest));
  useRegisterCommands(recentCommands, [recentKey]);

  const action = (command: Omit<PaletteCommand, "group"> & { icon: LucideIcon }): PaletteCommand => ({ group: "Actions", ...command });
  useRegisterCommands([
    { id: "action:connect-agent", group: "Go to", label: CONNECT_NAV.label, keywords: CONNECT_NAV.keywords, icon: Cable, order: NAV_ITEMS.length, run: ({ navigate: go }) => go(CONNECT_NAV.path) },
    { id: "action:open-settings", group: "Go to", label: "Open settings", keywords: [SETTINGS_NAV.path, ...SETTINGS_NAV.keywords], icon: Settings, shortcut: SETTINGS_NAV.shortcut, order: NAV_ITEMS.length + 1, run: ({ navigate: go }) => go(SETTINGS_NAV.path) },
    { id: "go:evidence", group: "Go to", label: "External reports", keywords: ["evidence", "import", "test reports"], icon: Paperclip, order: NAV_ITEMS.length + 2,
      run: ({ navigate: go }) => go("/evaluations/reports") },
    { id: "go:findings", group: "Go to", label: "Compare findings", keywords: ["baseline", "candidate", "regressions"], icon: GitCompare, order: NAV_ITEMS.length + 3,
      run: ({ navigate: go }) => go("/evaluations/reports/findings") },
    { id: "filter:errors", group: "Run filters", label: "Runs with errors", keywords: ["failures", "failed runs", "tool errors", "triage"], icon: CircleAlert,
      run: ({ navigate: go }) => go(runsLink({ status: ["failed", "completed_with_errors"] })) },
    { id: "filter:running", group: "Run filters", label: "Running now", keywords: ["live", "active runs"], icon: Activity,
      run: ({ navigate: go }) => go(runsLink({ status: ["running"] })) },
    action({
      id: "action:load-samples",
      label: "Load sample runs",
      keywords: ["demo", "traces", "example", "seed"],
      icon: PlayCircle,
      order: 0,
      keepOpen: true,
      run: async ({ navigate: go, announce, close }) => {
        if (sampleLoad) { announce("Already loading sample runs…"); return; }
        announce("Loading sample runs…");
        const openedIn = paletteSession();
        sampleLoad = replayDemoTraces();
        try {
          const ids = await sampleLoad;
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: RUNS_KEY, exact: true }),
            queryClient.invalidateQueries({ queryKey: RECENT_RUNS_KEY, exact: true }),
          ]);
          if (paletteSession() !== openedIn) return;
          close();
          go(ids[0] ? runPath(ids[0]) : "/runs");
        } finally {
          sampleLoad = null;
        }
      },
    }),
    action({ id: "action:toggle-theme", label: "Toggle theme", keywords: ["dark", "light", "appearance", "colour", "color"], icon: Contrast, order: 1, run: toggleTheme }),
    action({ id: "action:system-theme", label: "Match system theme", keywords: ["appearance", "auto", "os"], icon: Contrast, order: 2, run: () => setThemePreference("system") }),
    action({
      id: "action:copy-otlp",
      label: "Copy OTLP endpoint",
      keywords: ["opentelemetry", "otel", "traces url", "exporter", "connect"],
      icon: Link2,
      order: 4,
      keepOpen: true,
      run: async ({ announce }) => {
        const endpoint = await readOtlpEndpoint();
        try {
          await navigator.clipboard.writeText(endpoint);
          announce(`Copied ${endpoint}`);
        } catch {
          announce(`Copy blocked by the browser. Endpoint: ${endpoint}`);
        }
      },
    }),
    action({ id: "action:toggle-sidebar", label: "Toggle sidebar", keywords: ["navigation", "collapse", "expand"], icon: PanelLeft, shortcut: "mod+b", order: 5, run: toggleSidebar }),
    { id: "help:shortcuts", group: "Help", label: "Keyboard shortcuts", keywords: ["keys", "hotkeys", "help"], icon: Keyboard, shortcut: "?", keepOpen: true, run: () => openShortcutSheet() },
  ], [toggleSidebar]);

  const shortcuts = useMemo<ShortcutDefinition[]>(() => [
    { id: "palette", keys: "mod+k", scope: "Global", description: "Open the command palette", allowInInputs: true, handler: () => openCommandPalette() },
    { id: "shortcut-sheet", keys: "?", scope: "Global", description: "Show keyboard shortcuts", handler: () => openShortcutSheet() },
    { id: "sidebar", keys: "mod+b", scope: "Global", description: "Collapse or expand the sidebar" },
    { id: "focus-filter", keys: "/", scope: "Global", description: "Focus the search or filter field on Runs and Search" },
    ...NAV_ITEMS.filter(item => item.shortcut).map<ShortcutDefinition>(item => ({
      id: `go:${item.id}`,
      keys: item.shortcut!,
      scope: "Go to",
      description: item.label,
      handler: () => { void navigate(item.path); },
    })),
    { id: "go:settings", keys: SETTINGS_NAV.shortcut, scope: "Go to", description: SETTINGS_NAV.label, handler: () => { void navigate(SETTINGS_NAV.path); } },
  ], [navigate]);
  useRegisterShortcuts(shortcuts, [shortcuts]);

  return null;
}
