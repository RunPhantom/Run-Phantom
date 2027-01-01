import fs from "fs";
import os from "os";
import path from "path";
import { SOURCE_ENTRY } from "./source-paths";
import { IS_PACKAGED_RUNTIME } from "./version";

export type AgentProviderId = "claude" | "codex" | "opencode";
export type AgentAnnotationSource = "claude-code" | "codex" | "opencode";

export interface AgentLoadout {
  tools: string[];
  mcps: string[];
  skills: string[];
  plugins: string[];
  slash_commands?: string[];
  model?: string;
}

export type AgentStreamEvent =
  | { type: "provider_session"; sessionId: string }
  | ({ type: "loadout" } & AgentLoadout)
  | { type: "text"; content: string }
  | { type: "status"; content: string }
  | { type: "error"; content: string }
  | { type: "tool_start"; id: string; name: string; input_preview?: string }
  | { type: "tool_finish"; id: string; ok: boolean; output_preview?: string }
  | { type: "thinking_delta"; content: string }
  | { type: "subagent_start"; parent_id: string; subagent: string }
  | { type: "permission_denied"; tool: string; reason: string }
  | { type: "usage"; input_tokens?: number; output_tokens?: number; cost_usd?: number }
  | { type: "done" };

export interface AgentCliChatInput {
  backendUrl: string;
  content: string;
  cwd: string;
  runId?: string | null;
  sessionId?: string | null;
  userMessageId?: string | null;
  resumeSessionId?: string | null;
  /** The saved choice of the user. Missing means that permission checks stay on. */
  allowChanges?: boolean;
  abortSignal?: AbortSignal;
}

export interface AgentCliChatHandlers {
  onEvent?(event: AgentStreamEvent): void;
  onProviderSession(sessionId: string): void;
  onText(content: string): void;
  onStatus(status: string): void;
  onError?(content: string): void;
}

export interface AgentCliChatResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

/** Every tool of the MCP server is in one of these lists; tests/agent-chat-access.suite.ts fails until a new one is. */
export const RUN_PHANTOM_MCP_TOOLS = {
  /** Reads, leaves a note on a run or moves the Run Phantom page. */
  withChecks: [
    "get_current_run", "query_traces", "get_span_payload", "get_run_outline", "get_span_context", "search_run", "search_runs", "search_span_hits", "search_suggestions",
    "get_fix_brief", "eval_compare", "app_observe", "browser_observe", "annotate", "show_in_ui",
  ],
  /** Starts a program, acts in a page, calls a paid model or changes saved work. */
  withSwitch: [
    "replay_run", "ask_agent", "app_session", "app_act", "app_assert", "app_flow", "browser_session", "browser_input", "browser_artifact",
    "eval_dataset", "eval_run", "eval_review", "eval_evidence",
  ],
} as const;

const STATE_PATH = path.join(os.homedir(), ".runphantom", "agent-provider.json");

interface AgentState { provider: AgentProviderId; allow_changes: Record<SwitchableProviderId, boolean> }

function readState(): AgentState {
  let saved: { provider?: unknown; allow_changes?: { claude?: unknown; codex?: unknown } | null } | null = null;
  try {
    saved = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {}
  return {
    provider: parseAgentProvider(saved?.provider) ?? "claude",
    allow_changes: { claude: saved?.allow_changes?.claude === true, codex: saved?.allow_changes?.codex === true },
  };
}

function writeState(state: AgentState): void {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify({ ...state, updated_at: new Date().toISOString() }, null, 2) + "\n");
}

export function getAgentProvider(): AgentProviderId {
  return parseAgentProvider(process.env.RUNPHANTOM_AGENT_PROVIDER) ?? readState().provider;
}

export function setAgentProvider(provider: AgentProviderId): AgentProviderId {
  writeState({ ...readState(), provider });
  return provider;
}

/** OpenCode has no switch: its permission requests are always denied (acp-sessions.ts). */
export type SwitchableProviderId = Exclude<AgentProviderId, "opencode">;

export interface AgentAccess {
  allowed: boolean;
  /** The environment variable that decides instead of the switch. */
  variable: string | null;
}

export function getAllowChanges(provider: AgentProviderId): boolean {
  return provider !== "opencode" && readState().allow_changes[provider];
}

export function setAllowChanges(provider: SwitchableProviderId, allowed: boolean): void {
  const state = readState();
  writeState({ ...state, allow_changes: { ...state.allow_changes, [provider]: allowed } });
}

const CLAUDE_MODES_WITH_CHECKS = ["default", "manual", "plan", "dontAsk"];

export function agentAccess(provider: SwitchableProviderId, allowChanges: boolean): AgentAccess {
  if (provider === "claude") {
    const mode = process.env.RUNPHANTOM_CLAUDE_PERMISSION_MODE;
    if (mode) return { allowed: !CLAUDE_MODES_WITH_CHECKS.includes(mode), variable: "RUNPHANTOM_CLAUDE_PERMISSION_MODE" };
    return { allowed: allowChanges, variable: null };
  }
  const bypass = process.env.RUNPHANTOM_CODEX_BYPASS_PERMISSIONS;
  const sandbox = process.env.RUNPHANTOM_CODEX_SANDBOX;
  if (bypass === "1" || bypass === "true") return { allowed: true, variable: "RUNPHANTOM_CODEX_BYPASS_PERMISSIONS" };
  if (sandbox) return { allowed: sandbox !== "read-only", variable: "RUNPHANTOM_CODEX_SANDBOX" };
  if (bypass) return { allowed: false, variable: "RUNPHANTOM_CODEX_BYPASS_PERMISSIONS" };
  return { allowed: allowChanges, variable: null };
}

export function claudePermissionMode(allowChanges: boolean): string {
  return process.env.RUNPHANTOM_CLAUDE_PERMISSION_MODE || (allowChanges ? "bypassPermissions" : "default");
}

/** Only this opens all Run Phantom tools. A mode or sandbox that lets the agent write files does not. */
export function bypassesChecks(provider: SwitchableProviderId, allowChanges: boolean): boolean {
  if (provider === "claude") return claudePermissionMode(allowChanges) === "bypassPermissions";
  const access = agentAccess("codex", allowChanges);
  return access.allowed && access.variable !== "RUNPHANTOM_CODEX_SANDBOX";
}

export function allowChangesHint(provider: SwitchableProviderId): string {
  const { variable } = agentAccess(provider, false);
  if (variable) return `the environment variable ${variable} decides this: the user can remove it and restart Run Phantom to choose in Settings, Agent endpoints`;
  return `the user can allow it in Run Phantom under Settings, Agent endpoints, with the switch "Let ${agentProviderLabel(provider)} change files and run commands without asking"`;
}

export function parseAgentProvider(value: unknown): AgentProviderId | null {
  return value === "claude" || value === "codex" || value === "opencode" ? value : null;
}

export function defaultAgentLoadout(provider: AgentProviderId): AgentLoadout {
  if (provider === "opencode") return { tools: [], mcps: [], skills: [], plugins: [], slash_commands: [] };
  return {
    tools: [...RUN_PHANTOM_MCP_TOOLS.withChecks, ...(bypassesChecks(provider, getAllowChanges(provider)) ? RUN_PHANTOM_MCP_TOOLS.withSwitch : [])].map(name => `runphantom.${name}`),
    mcps: ["runphantom"],
    skills: [],
    plugins: [],
    slash_commands: provider === "claude" ? [] : ["/clear", "/trace"],
  };
}

export function agentProviderLabel(provider: AgentProviderId): string {
  return provider === "opencode" ? "OpenCode" : provider === "codex" ? "Codex" : "Claude Code";
}

export function agentAnnotationSource(provider: AgentProviderId): AgentAnnotationSource {
  return provider === "opencode" ? "opencode" : provider === "codex" ? "codex" : "claude-code";
}

export interface RunPhantomSidepanelPromptInput {
  provider: AgentProviderId;
  localMcpName: string;
  allowChanges?: boolean;
  runId?: string | null;
}

export function runPhantomSidepanelPrompt(input: RunPhantomSidepanelPromptInput): string {
  if (input.provider === "opencode") return "You are replying inside the Run Phantom coding sidepanel. No Run Phantom MCP server is attached to this ACP session. Do not claim access to captured traces or tools that have not been provided.";
  return [
    ...baseSidepanelInstructions(input.localMcpName),
    ...prioritizationInstructions(input.provider),
    providerCapabilities(input.provider),
    ...(bypassesChecks(input.provider, input.allowChanges === true) ? [] : [checksInstruction(input.provider)]),
    runInstruction(input.runId),
  ].join(" ");
}

function baseSidepanelInstructions(localMcpName: string): string[] {
  return [
    "You are replying inside the Run Phantom sidepanel.",
    "Run Phantom is the local-first diagnostics and replay UI for inspecting agent runs, spans, payloads, and annotations.",
    "You are the sidepanel coding assistant, not the captured agent whose trace is being inspected, unless a tool explicitly continues captured agent context.",
    "Your stdout is streamed directly into the Run Phantom chat UI.",
    "Use normal assistant text as your final answer. Markdown is supported.",
    `The local Run Phantom MCP server is configured as ${localMcpName}; its tool descriptions and schemas are authoritative.`,
    "Use the exact argument names and types from each MCP tool schema.",
    "For broad requests, understand the user's goal and inspect relevant local project context before selecting trace queries.",
    "When a concrete trace or span matters, show it in the Run Phantom UI as well as explaining it unless the user clearly wants text only.",
  ];
}

function prioritizationInstructions(provider: AgentProviderId): string[] {
  const localContext = provider === "claude"
    ? "Use relevant Claude Code memory, project context, and available MCPs."
    : "Use the active workspace, conversation context, and available MCPs.";
  return [
    "Treat open-ended prioritization questions as requests to gather local context before answering.",
    localContext,
    "Do not claim that you lack visibility until you have checked the relevant available context or identified the unavailable source.",
  ];
}

function providerCapabilities(provider: AgentProviderId): string {
  return provider === "claude"
    ? "You may also use the user's normal Claude Code tools, skills, memories, and MCP servers when relevant."
    : "You may also use your normal Codex workspace capabilities when relevant.";
}

function checksInstruction(provider: SwitchableProviderId): string {
  return "The permission checks of this chat are on, and you cannot ask for permission here. " +
    "The Run Phantom tools that replay a run, ask the captured agent, act in an app or a browser, or work with datasets, evaluations and reviews are switched off. " +
    `If the user wants one of these, or if a step is refused, do not look for another way. Say what you cannot do, and that ${allowChangesHint(provider)}.`;
}

function runInstruction(runId?: string | null): string {
  return runId
    ? `The current Run Phantom trace is ${runId}. When the user refers to this trace, screen, or selected span, use the local Run Phantom MCP server to inspect it.`
    : "No Run Phantom trace is selected. If the user asks about the current trace or screen, use the local Run Phantom MCP server to resolve the focused run.";
}

export function resolveRunPhantomMcpCommand(): { command: string; args: string[] } {
  if (!IS_PACKAGED_RUNTIME && fs.existsSync(SOURCE_ENTRY)) {
    return { command: process.execPath, args: [SOURCE_ENTRY, "mcp"] };
  }
  return { command: process.execPath, args: ["mcp"] };
}
