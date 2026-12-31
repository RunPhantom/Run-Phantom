import { manageClaudeHooks } from "./coding-hooks/commands";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import tty from "node:tty";
import { applyInstallPlan, mcpCleanupWarnings } from "./install/apply";
import { agentLabel, installedAgents } from "./install/detect";
import { buildInstallPlan } from "./install/plan";
import { runInstallWizard } from "./install/wizard";
import type { InstallScope } from "./install/types";
import { ensurePrivateFolder } from "./owner-file";
import { enableRunPhantomStartup, type RunPhantomStartupCommand } from "./runphantom-startup";
import { SOURCE_ENTRY } from "./source-paths";
import { IS_PACKAGED_RUNTIME, VERSION } from "./version";

interface ParsedArgs {
  scope: InstallScope | null;
  cwd: string;
  binPath: string | null;
  registryFile: string | null;
  bundleRoot: string | null;
  explicit: boolean;
  hookCaptureMode: "metadata" | "full";
  hookFullConsent: boolean;
  startAtLogin: boolean;
}

class UsageError extends Error {}

function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = {
    scope: null,
    cwd: process.cwd(),
    binPath: null,
    registryFile: null,
    bundleRoot: null,
    explicit: argv.length > 0,
    hookCaptureMode: "metadata",
    hookFullConsent: false,
    startAtLogin: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--full") out.hookCaptureMode = "full";
    else if (arg === "--consent-full") out.hookFullConsent = true;
    else if (arg === "--start-at-login") out.startAtLogin = true;
    else if (arg === "--global") out.scope = "global";
    else if (arg === "--local") out.scope = "local";
    else if (arg.startsWith("--scope=")) out.scope = parseScope(arg.slice("--scope=".length));
    else if (arg === "--scope") out.scope = parseScope(argv[++i] ?? "");
    else if (arg.startsWith("--cwd=")) out.cwd = path.resolve(arg.slice("--cwd=".length));
    else if (arg === "--cwd") out.cwd = path.resolve(argv[++i] ?? process.cwd());
    else if (arg.startsWith("--bin-path=")) out.binPath = arg.slice("--bin-path=".length);
    else if (arg === "--bin-path") out.binPath = argv[++i] ?? null;
    else if (arg.startsWith("--registry-file=")) out.registryFile = arg.slice("--registry-file=".length);
    else if (arg === "--registry-file") out.registryFile = argv[++i] ?? null;
    else if (arg.startsWith("--bundle-root=")) out.bundleRoot = arg.slice("--bundle-root=".length);
    else if (arg === "--bundle-root") out.bundleRoot = argv[++i] ?? null;
    else if (arg === "-h" || arg === "--help") {
      printHelp();
      process.exit(0);
    } else {
      throw new UsageError(`unknown flag: ${arg}`);
    }
  }

  if (out.hookCaptureMode === "full" && (out.scope !== "local" || !out.hookFullConsent)) throw new UsageError("full hook capture requires --local --full --consent-full");
  return out;
}

function parseScope(input: string): InstallScope {
  if (input === "global" || input === "local") return input;
  throw new UsageError(`--scope must be 'global' or 'local', got '${input}'`);
}

function hasInteractiveStdin(): boolean {
  return Boolean((process.stdin as { isTTY?: boolean }).isTTY);
}

function openTtyInput(): tty.ReadStream | null {
  if (process.env.RUNPHANTOM_SETUP_TTY !== "1") return null;
  try {
    return new tty.ReadStream(fs.openSync("/dev/tty", "r+"));
  } catch {
    return null;
  }
}

function printHelp(): void {
  console.log(`runphantom setup ${VERSION} — connect Run Phantom to AI coding agents

USAGE
    runphantom setup
    runphantom setup --global
    runphantom setup --local

WHAT IT INSTALLS
    Skills, an MCP server entry and, for Claude Code and Cursor, session hooks.
    Only for the coding agents that it finds on this computer. It says what it
    added for each of them.

FLAGS
    --global          Install for every project on this machine (default)
    --local           Install only for --cwd / current project
    --scope=<scope>   global | local
    --cwd=<dir>       Project directory for local installs (default: cwd)
    --start-at-login  Start Run Phantom each time you log in (default: no)
    --full --consent-full  Explicit local consent to retained redacted bodies
    --bin-path=<p>    Override the runphantom binary path used by MCP entries
`);
}

function summarizeInstall(): string {
  return [
    "Next steps:",
    "  Run /instrument-agent inside your AI coding agent.",
    "",
  ].join("\n");
}

function shouldStartRunPhantom(args: ParsedArgs): boolean {
  return !process.env.RUNPHANTOM_SKIP_START && !args.registryFile && !args.bundleRoot;
}

function shouldConfigureStartup(args: ParsedArgs): boolean {
  return !process.env.RUNPHANTOM_SKIP_STARTUP && !args.registryFile && !args.bundleRoot;
}

function runPhantomCommand(args: string[]): RunPhantomStartupCommand {
  return IS_PACKAGED_RUNTIME
    ? { program: process.execPath, args }
    : { program: process.execPath, args: [SOURCE_ENTRY, ...args] };
}

function configureStartup(args: ParsedArgs): void {
  if (!args.startAtLogin || !shouldConfigureStartup(args)) return;
  if (!IS_PACKAGED_RUNTIME) { console.warn("setup: only the installed command can start at login. See Install in the README."); return; }
  try {
    const result = enableRunPhantomStartup({ command: runPhantomCommand(["serve"]) });
    if (result.ok) console.log(`${result.message} ${result.file}`);
    else console.warn(`setup: ${result.message}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`setup: failed to configure Run Phantom startup: ${message}`);
  }
}

function openRunPhantom(): number {
  const command = runPhantomCommand(["open"]);
  const result = spawnSync(
    command.program,
    command.args,
    { env: process.env, stdio: "inherit" },
  );
  if ((result.status ?? 1) === 0) return 0;
  console.error("setup: failed to open Run Phantom.");
  return result.status ?? 1;
}

function installSucceeded(result: Awaited<ReturnType<typeof applyInstallPlan>>): boolean {
  return result.items.every((item) => item.skillsFailed.length === 0 && item.mcp.success);
}

function warnMcpCleanupFailures(result: Awaited<ReturnType<typeof applyInstallPlan>>): void {
  for (const item of result.items) {
    for (const msg of mcpCleanupWarnings(item)) {
      console.warn(`setup: ${msg}`);
    }
  }
}

const hooksLine = (agent: string, args: ParsedArgs): string => `${agent}: its next sessions in ${args.cwd} appear under Runs${args.hookCaptureMode === "full" ? "." : ", without the text of messages."}`;

async function finishSetup(args: ParsedArgs, result: Awaited<ReturnType<typeof applyInstallPlan>>): Promise<number> {
  warnMcpCleanupFailures(result);
  const success = installSucceeded(result);
  for (const { agent, mcp, skillsInstalled } of result.items) if (mcp.success) console.log(`${agentLabel(agent)}: ${skillsInstalled.length} skills, and the MCP server in ${mcp.path}`);
  if (success && shouldStartRunPhantom(args)) {
    configureStartup(args);
    const startCode = openRunPhantom();
    if (startCode !== 0) return startCode;
  }
  if (success && !args.registryFile && !args.bundleRoot) {
    if (result.items.some(item => item.agent === "claude-code")) try {
      await manageClaudeHooks({ action: "install", scope: args.scope ?? "global", workspace: fs.realpathSync(args.cwd), captureMode: args.hookCaptureMode, fullConsent: args.hookFullConsent });
      console.log(hooksLine("Claude Code", args));
    } catch (error) { console.error("setup: Claude hook configuration failed:", error instanceof Error ? error.message : "unavailable"); return 1; }
    if (result.items.some(item => item.agent === "cursor")) {
      try {
        await manageClaudeHooks({ action: "install", vendor: "cursor", scope: args.scope ?? "global", workspace: fs.realpathSync(args.cwd), captureMode: args.hookCaptureMode, fullConsent: args.hookFullConsent });
        console.log(hooksLine("Cursor", args));
      } catch (error) { console.error("setup: Cursor hook configuration failed:", error instanceof Error ? error.message : "unavailable"); return 1; }
    }
  }
  process.stdout.write(summarizeInstall());
  return success ? 0 : 1;
}

export async function cmdSetup(argv: string[]): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(err.message);
      console.error("run `runphantom setup --help` for usage.");
      return 64;
    }
    throw err;
  }

  // Acquire an interactive input stream once: a real TTY stdin, or /dev/tty
  // when the installer pipes us through bash (RUNPHANTOM_SETUP_TTY=1).
  const ttyInput = hasInteractiveStdin() ? null : openTtyInput();
  const interactive = hasInteractiveStdin() || Boolean(ttyInput);
  const apply: typeof applyInstallPlan = (plan, options) => {
    ensurePrivateFolder(path.join(os.homedir(), ".runphantom"));
    return applyInstallPlan(plan, options);
  };

  try {
    if (!args.explicit && interactive) {
      const { plan, skipped, startAtLogin } = await runInstallWizard({ cwd: args.cwd, input: ttyInput ?? undefined });
      if (skipped) return 0;
      args.scope = plan.items[0]?.scope ?? args.scope;
      args.startAtLogin = startAtLogin === true;
      const result = await apply(plan, {
        binPath: args.binPath ?? undefined,
        registryFile: args.registryFile ?? undefined,
        bundleRoot: args.bundleRoot ?? undefined,
      });
      const code = await finishSetup(args, result);
      return code;
    }

    const scope = args.scope ?? "global";
    const agents = await installedAgents({ scope, cwd: args.cwd });
    if (agents.length === 0) {
      console.error("setup: none of the supported coding agents was found on this computer: Claude Code, Codex, Cursor, OpenCode or Windsurf.");
      return 64;
    }

    const plan = buildInstallPlan({ agents, scope, cwd: args.cwd });
    const result = await apply(plan, {
      binPath: args.binPath ?? undefined,
      registryFile: args.registryFile ?? undefined,
      bundleRoot: args.bundleRoot ?? undefined,
    });
    return await finishSetup(args, result);
  } finally {
    ttyInput?.destroy();
  }
}
