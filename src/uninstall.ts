import { removeConfiguredClaudeHooks } from "./coding-hooks/commands";
import { removeConfiguredCodexHooks } from "./coding-hooks/codex-install";
import { askLine } from "./ask-line";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getCanonicalSkillsDir,
  getSkillAgentDir,
  isSkillAgentType,
  sanitizeName,
} from "agent-install/skill";
import { SKILLS } from "./init-skills";
import { RUNPHANTOM_SECRET_STORE_PATH_ENV, secretStorePath } from "./secret-store";
import { getSupportedInstallAgents } from "./install/detect";
import {
  installRegistryId,
  loadInstallRegistry,
  type InstallRegistryEntry,
} from "./install/registry";
import { findOwnedMcpEntries, removeOwnedMcpEntries } from "./install/owned-mcp";
import {
  disableRunPhantomStartup,
  NO_STARTUP,
  runPhantomStartupFile,
  runPhantomStartupLoaded,
  stopRunPhantomStartup,
  type RunPhantomStartupDisableOptions,
} from "./runphantom-startup";
import { databaseInUse, databaseReason, databaseReleased, findRecordedDaemon, holdDatabase, pidFile, portFile, processAlive, removeReleased, whenDatabaseReleased } from "./daemon-process";
import { listStartedAgents, stopStartedAgents } from "./replay-processes";
import { VERSION } from "./version";

interface ParsedUninstallArgs {
  wipe: boolean;
  yes: boolean;
  dryRun: boolean;
  registryFile: string | null;
}

export interface RunUninstallOptions {
  wipe?: boolean;
  dryRun?: boolean;
  registryFile?: string;
  homeDir?: string;
  cwd?: string;
  execPath?: string;
  platform?: NodeJS.Platform;
  runCommand?: RunPhantomStartupDisableOptions["runCommand"];
  stopTimeoutMs?: number;
}

export interface RunUninstallResult {
  ok: boolean;
  dryRun: boolean;
  removed: string[];
  warnings: string[];
  failures: string[];
}

class UsageError extends Error {}

const INSTALLER_BLOCK_START = "# Added by Run Phantom installer";
const INSTALLER_BLOCK_END = "# End Run Phantom installer";
/** install.sh leaves this empty file beside a program that it put into a folder of the person's choice. */
const INSTALLED_MARK = ".runphantom-installed";

function parseArgs(argv: string[]): ParsedUninstallArgs {
  const out: ParsedUninstallArgs = {
    wipe: false,
    yes: false,
    dryRun: false,
    registryFile: null,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--wipe") out.wipe = true;
    else if (arg === "--yes" || arg === "-y") out.yes = true;
    else if (arg === "--dry-run") out.dryRun = true;
    else if (arg.startsWith("--registry-file=")) out.registryFile = arg.slice("--registry-file=".length);
    else if (arg === "--registry-file") out.registryFile = argv[++i] ?? null;
    else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new UsageError(`unknown flag: ${arg}`);
    }
  }

  return out;
}

function printHelp(): void {
  console.log(`runphantom uninstall ${VERSION} — remove Run Phantom from this machine

USAGE
    runphantom uninstall [--wipe] [--yes] [--dry-run]

WHAT IT DOES
    Removes Run Phantom skills, MCP entries, startup registration, PATH edits,
    and the installed binary. Stops the daemon and the replay agents that Run
    Phantom started. Local traces are preserved by default.

FLAGS
    --wipe       Also delete the local Run Phantom DB, saved provider keys, settings,
                 browser captures, logs, bundles, and caches.
    -y, --yes    Skip confirmation prompts.
    --dry-run    Print what would be removed without modifying files.
`);
}

function stateDir(homeDir: string): string {
  return path.join(homeDir, ".runphantom");
}

function defaultRegistryFile(homeDir: string): string {
  return path.join(stateDir(homeDir), "install-registry.json");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function stopRunPhantomDaemon(opts: Pick<RunUninstallOptions, "platform" | "runCommand"> & {
  homeDir: string;
  dryRun: boolean;
  removed: string[];
  failures: string[];
  timeoutMs: number;
}): Promise<void> {
  const root = stateDir(opts.homeDir), database = path.join(root, "runphantom.db");
  let found = await findRecordedDaemon(root);
  if (!found.pid && (found.doubt || databaseInUse(database)) && !opts.dryRun) {
    // The login service runs a daemon that no file names, so look again once it has stopped.
    stopRunPhantomStartup(opts);
    found = await findRecordedDaemon(root);
  }
  const { pid, doubt, strayPid } = found;
  if (strayPid) {
    opts.failures.push(`nothing was signalled: ${doubt}. If it is Run Phantom, stop it yourself; otherwise delete ${pidFile(root)}. Then run uninstall again`);
    return;
  }
  // Whatever else answers on the recorded port does not use this profile's data. A dry run cannot tell whether the login service does.
  if (!pid && databaseInUse(database) && !opts.dryRun) {
    opts.failures.push(`a Run Phantom daemon is still using ${database}. Stop it, for example with Ctrl+C in its terminal, then run uninstall again`);
    return;
  }
  if (!pid) {
    removeFile(pidFile(stateDir(opts.homeDir)), "stale Run Phantom pid file", opts);
    removeFile(portFile(stateDir(opts.homeDir)), "stale Run Phantom port file", opts);
    return;
  }

  if (opts.dryRun) {
    opts.removed.push(`would stop Run Phantom daemon pid ${pid}`);
    return;
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch (err) {
    opts.failures.push(`failed to signal Run Phantom pid ${pid}: ${(err as Error).message}`);
    return;
  }

  const deadline = Date.now() + opts.timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) {
      removeFile(pidFile(stateDir(opts.homeDir)), "Run Phantom pid file", opts);
      removeFile(portFile(stateDir(opts.homeDir)), "Run Phantom port file", opts);
      opts.removed.push(`stopped Run Phantom daemon pid ${pid}`);
      // The login service may run a second daemon, on the default database.
      if (databaseInUse(database)) stopRunPhantomStartup(opts);
      if (!await databaseReleased(database)) opts.failures.push(`another Run Phantom daemon is still using ${database}. Stop it, for example with Ctrl+C in its terminal, then run uninstall again`);
      return;
    }
    await sleep(100);
  }
  opts.failures.push(`Run Phantom pid ${pid} did not exit within ${opts.timeoutMs}ms`);
}

async function stopReplayAgents(homeDir: string, opts: { dryRun: boolean; removed: string[]; failures: string[] }): Promise<void> {
  if (opts.dryRun) {
    for (const { eventName, pid } of await listStartedAgents(stateDir(homeDir))) opts.removed.push(`would stop replay agent ${eventName} pid ${pid}`);
    return;
  }
  const { stopped, running } = await stopStartedAgents(stateDir(homeDir));
  for (const { eventName, pid } of stopped) opts.removed.push(`stopped replay agent ${eventName} pid ${pid}`);
  for (const { eventName, pid } of running) opts.failures.push(`replay agent ${eventName} pid ${pid} did not stop. Stop it yourself, then run uninstall again`);
}

/** Also true for a link whose target is gone. */
const present = (file: string): boolean => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;

/** Agents share skill folders, so the same path can come up more than once. */
function announce(label: string, target: string, opts: { removed: string[] }): void {
  if (present(target) && !opts.removed.some(item => item.endsWith(`: ${target}`))) opts.removed.push(`would remove ${label}: ${target}`);
}

function removeFile(
  file: string,
  label: string,
  opts: { dryRun: boolean; removed: string[]; failures: string[] },
): void {
  if (opts.dryRun) {
    announce(label, file, opts);
    return;
  }
  try {
    if (!present(file)) return;
    fs.rmSync(file, { force: true });
    opts.removed.push(`removed ${label}: ${file}`);
  } catch (err) {
    opts.failures.push(`failed to remove ${label} ${file}: ${(err as Error).message}`);
  }
}

async function removePath(
  target: string,
  label: string,
  opts: { dryRun: boolean; removed: string[]; failures: string[] },
): Promise<void> {
  if (opts.dryRun) {
    announce(label, target, opts);
    return;
  }
  try {
    if (!present(target)) return;
    await removeReleased(target);
    opts.removed.push(`removed ${label}: ${target}`);
  } catch (err) {
    opts.failures.push(`failed to remove ${label} ${target}: ${(err as Error).message}`);
  }
}

function removeEmptyDir(target: string): void {
  try {
    fs.rmdirSync(target);
  } catch {
    // Directory absence and non-empty directories are both safe no-ops here.
  }
}

/** Deletes folders that hold nothing but folders. */
function removeEmptyTree(target: string): void {
  if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) if (entry.isDirectory()) removeEmptyTree(path.join(target, entry.name));
  removeEmptyDir(target);
}

/** Hooks can only be removed with the database that lists them. Without it, their entries stay and call a program that is gone. */
function leftoverHooks(folders: Iterable<string>): string[] {
  const files = [...new Set(folders)].flatMap(folder => [[".claude", "settings.json"], [".claude", "settings.local.json"], [".cursor", "hooks.json"], [".codex", "hooks.json"]].map(parts => path.join(folder, ...parts)));
  return files.filter(file => { try { return /\bhooks\W+handle\W+(claude|cursor|codex)\b/.test(fs.readFileSync(file, "utf8")); } catch { return false; } });
}

function fallbackEntries(homeDir: string, cwd: string): InstallRegistryEntry[] {
  const now = new Date().toISOString();
  const entries: InstallRegistryEntry[] = [];
  const includeGlobal = path.resolve(homeDir) === path.resolve(os.homedir());
  const scopes = includeGlobal ? (["global", "local"] as const) : (["local"] as const);

  for (const scope of scopes) {
    const agents = getSupportedInstallAgents({ scope, cwd })
      .filter((agent) => agent.supportsSkills || agent.supportsMcp)
      .map((agent) => agent.agent);

    for (const agent of agents) {
      const entryCwd = scope === "local" ? cwd : null;
      entries.push({
        id: installRegistryId(agent, scope, entryCwd),
        agent,
        scope,
        cwd: entryCwd,
        installer: "agent-install",
        runPhantomVersion: VERSION,
        installedAt: now,
        updatedAt: now,
      });
    }
  }

  // Windsurf's global config needs an explicit fallback when discovery data changes.
  if (includeGlobal && !entries.some((entry) => entry.id === "global:windsurf")) {
    entries.push({
      id: "global:windsurf",
      agent: "windsurf",
      scope: "global",
      cwd: null,
      installer: "agent-install",
      runPhantomVersion: VERSION,
      installedAt: now,
      updatedAt: now,
    });
  }

  return entries;
}

function loadEntries(opts: {
  registryFile: string;
  homeDir: string;
  cwd: string;
  dryRun: boolean;
  removed: string[];
  warnings: string[];
}): { entries: InstallRegistryEntry[]; registryLoaded: boolean } {
  try {
    const registry = loadInstallRegistry(opts.registryFile);
    if (registry.installs.length === 0) {
      const next = opts.dryRun ? "run uninstall in that project's folder instead" : "install Run Phantom again if this removed it, then run uninstall once in that project's folder";
      opts.removed.push(`no record of a setup for coding agents, so only your home folder and the current folder ${opts.cwd} were checked. If you set it up inside another project, ${next}`);
      return { entries: fallbackEntries(opts.homeDir, opts.cwd), registryLoaded: false };
    }
    return { entries: registry.installs, registryLoaded: true };
  } catch (err) {
    opts.warnings.push(
      `could not read install registry at ${opts.registryFile}: ${(err as Error).message}; falling back to best-effort cleanup`,
    );
    return { entries: fallbackEntries(opts.homeDir, opts.cwd), registryLoaded: false };
  }
}

async function removeSkillsForEntry(
  entry: InstallRegistryEntry,
  opts: { dryRun: boolean; removed: string[]; failures: string[] },
): Promise<void> {
  if (!isSkillAgentType(entry.agent)) return;

  const isGlobal = entry.scope === "global";
  const cwd = entry.cwd ?? process.cwd();
  for (const skill of SKILLS) {
    const name = sanitizeName(skill);
    await removePath(
      path.join(getCanonicalSkillsDir(isGlobal, cwd), name),
      `${entry.scope} canonical skill ${name}`,
      opts,
    );
    await removePath(
      path.join(getSkillAgentDir(entry.agent, { global: isGlobal, cwd }), name),
      `${entry.agent} skill ${name}`,
      opts,
    );
  }
}

function removeMcpForEntry(
  entry: InstallRegistryEntry,
  homeDir: string,
  opts: { dryRun: boolean; removed: string[]; failures: string[] },
): void {
  const cwd = entry.cwd ?? process.cwd();

  if (opts.dryRun) {
    try {
      const owned = findOwnedMcpEntries({ agent: entry.agent, scope: entry.scope, cwd, homeDir });
      if (owned.length === 0) {
        opts.removed.push(`no ${entry.agent} MCP entry to remove (${entry.scope})`);
      }
      for (const o of owned) {
        opts.removed.push(`would remove ${entry.agent} MCP server '${o.serverName}' (${entry.scope}, matched by ${o.matchedBy})`);
      }
    } catch (err) {
      opts.failures.push(`failed to scan ${entry.agent} MCP config: ${(err as Error).message}`);
    }
    return;
  }

  try {
    const results = removeOwnedMcpEntries({ agent: entry.agent, scope: entry.scope, cwd, homeDir });
    for (const r of results) {
      if (r.error) {
        opts.failures.push(`failed to remove ${entry.agent} MCP '${r.entry.serverName}' from ${r.entry.path}: ${r.error}`);
      } else if (r.removed) {
        opts.removed.push(`removed ${entry.agent} MCP '${r.entry.serverName}' from ${r.entry.path}`);
      }
    }
  } catch (err) {
    opts.failures.push(`failed to scan ${entry.agent} MCP config: ${(err as Error).message}`);
  }
}

function removeStartup(opts: RunUninstallOptions & { homeDir: string; wasLoaded: boolean; removed: string[]; failures: string[] }): void {
  if (opts.dryRun) {
    const file = runPhantomStartupFile(opts.platform ?? process.platform, opts.homeDir);
    opts.removed.push(file && present(file) ? `would remove Run Phantom startup registration (${file})` : opts.wasLoaded ? "would stop Run Phantom startup service" : NO_STARTUP);
    return;
  }
  const result = disableRunPhantomStartup({
    wasLoaded: opts.wasLoaded,
    homeDir: opts.homeDir,
    platform: opts.platform,
    runCommand: opts.runCommand,
  });
  if (result.ok || result.skipped) {
    opts.removed.push(result.message + (result.file ? ` (${result.file})` : ""));
  } else {
    opts.failures.push(result.message + (result.file ? ` (${result.file})` : ""));
  }
}

function removeShellPathBlocks(
  homeDir: string,
  opts: { dryRun: boolean; removed: string[]; failures: string[] },
): void {
  const files = [
    path.join(homeDir, ".zshrc"),
    path.join(homeDir, ".bashrc"),
    path.join(homeDir, ".profile"),
    path.join(homeDir, ".config", "fish", "config.fish"),
  ];
  const block = new RegExp(
    `(?:^|\\n)${escapeRegExp(INSTALLER_BLOCK_START)}\\n[\\s\\S]*?\\n${escapeRegExp(INSTALLER_BLOCK_END)}\\n?`,
    "g",
  );

  for (const file of files) {
    let original: string;
    try {
      original = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (!block.test(original)) continue;
    block.lastIndex = 0;
    if (opts.dryRun) {
      opts.removed.push(`would remove shell PATH block from ${file}`);
      continue;
    }
    const updated = original.replace(block, (match) => (match.startsWith("\n") ? "\n" : ""));
    try {
      fs.writeFileSync(file, updated);
      opts.removed.push(`removed shell PATH block from ${file}`);
    } catch (err) {
      opts.failures.push(`failed to update ${file}: ${(err as Error).message}`);
    }
  }
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function wipeState(
  homeDir: string,
  opts: { dryRun: boolean; removed: string[]; failures: string[] },
): Promise<void> {
  const root = stateDir(homeDir);
  const db = path.join(root, "runphantom.db");
  const targets = [
    db,
    `${db}-wal`,
    `${db}-shm`,
    path.join(root, "runphantom.log"),
    path.join(root, "runphantom.startup.log"),
    pidFile(stateDir(homeDir)),
    portFile(stateDir(homeDir)),
    path.join(root, "daemons"),
    path.join(root, "bundles"),
    path.join(root, "migrations"),
    path.join(root, "updates"),
    path.join(root, "agents.json"),
    path.join(root, "replay-projects.json"),
    path.join(root, "active-workspace.json"),
    path.join(root, "secrets.json"),
    path.join(root, "agent-provider.json"),
    path.join(root, "local-judge.json"),
    path.join(root, "dataset-execution-policy.json"),
    path.join(root, "browser-artifacts"),
    path.join(root, "ui-cache"),
  ];

  for (const target of targets) await removePath(target, "Run Phantom state", opts);

  // Replay command logs use the project basename in the filename, and each owner of the database has a lock file, so glob.
  try {
    for (const entry of fs.readdirSync(root)) {
      // This command holds the lock of the daemon, and removes these files when it lets go.
      if (!opts.dryRun && /^runphantom\.db\.hook-owner\.lock(-journal)?$/.test(entry)) continue;
      // A crash while a key is saved can leave the temporary file with it.
      if (/^replay-.*\.log$/.test(entry) || /^\.secrets\.json\..+\.tmp$/.test(entry) || /^runphantom\.db\.[\w.-]+\.lock(-journal)?$/.test(entry)) {
        await removePath(path.join(root, entry), "Run Phantom state", opts);
      }
    }
  } catch {
    // State dir doesn't exist; nothing to scan.
  }
}

/** What this command leaves on the computer although a person may not expect it. */
function keptData(homeDir: string, wiped: boolean): string[] {
  const root = stateDir(homeDir), kept: string[] = [], own = path.join(root, "secrets.json");
  const custom = process.env[RUNPHANTOM_SECRET_STORE_PATH_ENV]?.trim() ? secretStorePath() : null;
  const database = path.join(root, "runphantom.db");
  if (!wiped && fs.existsSync(database)) kept.push(`kept your runs and test cases in ${database}. Run uninstall with --wipe to delete them as well`);
  const chosen = process.env.RUNPHANTOM_DB_PATH?.trim();
  if (chosen && fs.existsSync(chosen) && realPath(chosen) !== realPath(database)) kept.push(`kept your runs and test cases in ${path.resolve(chosen)}, which RUNPHANTOM_DB_PATH names. Delete that file to remove them`);
  if (!wiped && fs.existsSync(own)) kept.push(`kept your saved provider keys in ${own}. Delete that file, or run uninstall with --wipe, to remove them`);
  if (custom && custom !== own && fs.existsSync(custom)) kept.push(`kept your saved provider keys in ${custom}, which ${RUNPHANTOM_SECRET_STORE_PATH_ENV} names. Delete that file to remove them`);
  if (wiped && fs.existsSync(path.join(root, "team"))) kept.push(`kept the data of the team service in ${path.join(root, "team")}. Delete that folder if nobody uses it any more`);
  return kept;
}

const realPath = (file: string): string => { try { return fs.realpathSync(file); } catch { return path.resolve(file); } };

/** Deletes the running program only from the folders that the installer and the README use, or from beside the mark of the installer. A link there may lead to the program of a package manager, so only the link goes. */
function removeBinary(
  execPath: string,
  homeDir: string,
  opts: { dryRun: boolean; removed: string[]; failures: string[]; warnings: string[] },
): void {
  const running = realPath(execPath);
  // From a source checkout, the running program is Bun. A build has the name of its platform, such as runphantom-bun-darwin-arm64.
  if (!/^runphantom/i.test(path.basename(execPath))) return;
  const name = /\.exe$/i.test(execPath) ? "runphantom.exe" : "runphantom";
  const own = path.dirname(running), chosen = present(path.join(own, INSTALLED_MARK)) ? [own] : [];
  const folders = new Map([...chosen, ...[[".local", "bin"], [".runphantom", "bin"]].map(parts => path.join(homeDir, ...parts))].map(folder => [realPath(folder), folder]));
  // Read before anything is deleted, because a link leads nowhere once its target is gone.
  const entries = [...folders.values()].map(folder => path.join(folder, name)).filter(present)
    .map(file => ({ file, link: fs.lstatSync(file).isSymbolicLink(), own: realPath(file) === running }));
  for (const { file } of entries.filter(entry => entry.own && entry.link)) removeFile(file, "link to the Run Phantom binary", opts);
  const program = entries.find(entry => entry.own && !entry.link);
  if (program) {
    removeFile(program.file, "Run Phantom binary", opts);
    removeFile(`${program.file}.prev`, "previous Run Phantom binary", opts);
    if (opts.dryRun || !present(program.file)) removeFile(path.join(own, INSTALLED_MARK), "mark of the installer", opts);
  } else opts.warnings.push(`kept the program ${running}, because it is not in a folder that Run Phantom installs to. Delete that file to remove it`);
  for (const { file } of entries.filter(entry => !entry.own)) opts.warnings.push(`kept ${file}, because it is not the program that runs now. Delete that file to remove it`);
}

function cleanupEmptyStateDirs(homeDir: string): void {
  for (const hooks of ["coding-hooks", "codex-hooks"]) removeEmptyTree(path.join(homeDir, ".runphantom", hooks));
  removeEmptyDir(path.join(homeDir, ".runphantom", "bin"));
  removeEmptyDir(path.join(homeDir, ".runphantom"));
}

export async function runUninstall(opts: RunUninstallOptions = {}): Promise<RunUninstallResult> {
  const homeDir = opts.homeDir ?? os.homedir();
  const cwd = opts.cwd ?? process.cwd();
  const registryFile = opts.registryFile ?? defaultRegistryFile(homeDir);
  const dryRun = Boolean(opts.dryRun);
  const wipe = Boolean(opts.wipe);
  const removed: string[] = [];
  const warnings: string[] = [];
  const failures: string[] = [];

  const wasLoaded = runPhantomStartupLoaded(opts);
  await stopRunPhantomDaemon({
    platform: opts.platform,
    runCommand: opts.runCommand,
    homeDir,
    dryRun,
    removed,
    failures,
    timeoutMs: opts.stopTimeoutMs ?? 5_000,
  });
  let daemonStopFailed = failures.length > 0;
  if (!daemonStopFailed) await stopReplayAgents(homeDir, { dryRun, removed, failures });
  let hookCleanupFailed = false;
  const hookDatabase = process.env.RUNPHANTOM_DB_PATH || path.join(homeDir, ".runphantom/runphantom.db");
  if (dryRun) {
    for (const [vendor, count] of [["Codex", () => removeConfiguredCodexHooks(homeDir, true)], ["Claude", () => removeConfiguredClaudeHooks(hookDatabase, true)]] as const) {
      try { const found = await count(); if (found) removed.push(`would remove ${found} owned ${vendor} hook installations`); }
      catch { warnings.push(`could not read which ${vendor} hooks are installed`); }
    }
  }
  if (!dryRun && !daemonStopFailed) {
    try { const count = await removeConfiguredCodexHooks(homeDir); if (count) removed.push(`removed ${count} owned Codex hook installations`); }
    catch { hookCleanupFailed = true; failures.push("failed to remove owned Codex hooks; preserving installation state for retry"); }
    try { const count = await whenDatabaseReleased(() => removeConfiguredClaudeHooks(hookDatabase)); if (count) removed.push(`revoked and removed ${count} owned Claude hook installations`); }
    catch (error) { hookCleanupFailed = true; failures.push(`failed to revoke owned Claude hook installations${databaseReason(error)}; preserving installation state for retry`); }
  }

  removeStartup({ ...opts, homeDir, wasLoaded, dryRun, removed, failures });

  const { entries, registryLoaded } = loadEntries({ registryFile, homeDir, cwd, dryRun, removed, warnings });
  for (const entry of entries) {
    removeMcpForEntry(entry, homeDir, { dryRun, removed, failures });
    await removeSkillsForEntry(entry, { dryRun, removed, failures });
  }

  if (failures.length === 0 && registryLoaded) {
    removeFile(registryFile, "install registry", { dryRun, removed, failures });
  } else if (registryLoaded) {
    warnings.push(`kept install registry for retry because cleanup had failures: ${registryFile}`);
  }

  removeShellPathBlocks(homeDir, { dryRun, removed, failures });

  // The steps above take a while, and what they waited for may have been a daemon that has started since.
  const database = path.join(stateDir(homeDir), "runphantom.db");
  let hold: ReturnType<typeof holdDatabase> = null, wiped = false;
  if (wipe && !dryRun && !daemonStopFailed && !hookCleanupFailed) {
    // Held until everything is deleted, so that no daemon starts to use what is about to go.
    let reason = "";
    if (await databaseReleased(database)) try { hold = holdDatabase(database); } catch (error) { reason = databaseReason(error) || " (unknown error)"; }
    if (!hold) { daemonStopFailed = true; failures.push(reason ? `the lock beside ${database} could not be taken${reason}. Nothing in it was deleted. If no Run Phantom daemon runs, delete ${database}.hook-owner.lock and run uninstall again` : `a Run Phantom daemon has started and is still using ${database}. Stop it, then run uninstall again`); }
  }
  try {
  if (wipe && !daemonStopFailed && !hookCleanupFailed) {
    await wipeState(homeDir, { dryRun, removed, failures }); wiped = true;
  } else if (wipe) {
    warnings.push("skipped local state wipe because daemon or hook cleanup did not complete");
  }

  if (failures.length === 0) removeBinary(opts.execPath ?? process.execPath, homeDir, { dryRun, removed, warnings, failures });
  else warnings.push("kept the Run Phantom binary, so that you can run uninstall again");
  } finally { hold?.release(wiped || undefined); }

  if (!dryRun) {
    cleanupEmptyStateDirs(homeDir);
    for (const file of leftoverHooks([homeDir, cwd, ...entries.flatMap(entry => entry.cwd ?? [])])) warnings.push(`${file} still has hooks that call Run Phantom, because the data that lists them is gone. Delete the entries with "hooks handle" in that file`);
  }
  warnings.push(...keptData(homeDir, wipe && !daemonStopFailed && !hookCleanupFailed));

  return { ok: failures.length === 0, dryRun, removed, warnings, failures };
}

async function confirmUninstall(wipe: boolean): Promise<string | null> {
  const detail = wipe
    ? "This will remove Run Phantom integrations, the binary, all local trace data, and your saved provider keys and settings."
    : "This will remove Run Phantom integrations and the binary. Local trace data and saved provider keys will be preserved.";
  console.error(detail);
  return askLine('Type "Y" to continue: ');
}

function printResult(result: RunUninstallResult): void {
  for (const warning of result.warnings) console.warn(`[uninstall] warning: ${warning}`);
  for (const item of result.removed) console.log(`[uninstall] ${item}`);
  for (const failure of result.failures) console.error(`[uninstall] ${failure}`);
  if (result.dryRun) {
    console.log("[uninstall] dry run complete; no changes made.");
  } else if (result.ok) {
    console.log("[uninstall] complete.");
    console.log("[uninstall] restart your shell to drop any in-memory PATH changes.");
  }
}

export async function cmdUninstall(argv: string[]): Promise<number> {
  let args: ParsedUninstallArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(err.message);
      console.error("run `runphantom uninstall --help` for usage.");
      return 64;
    }
    throw err;
  }

  if (!args.yes && !args.dryRun) {
    const answer = await confirmUninstall(args.wipe);
    if (answer?.trim().toLowerCase() !== "y") {
      console.error(answer === null ? "\nuninstall cancelled, because nobody answered. Nothing was removed. Add --yes to go on without a question." : "uninstall cancelled");
      return 1;
    }
  }

  const result = await runUninstall({
    wipe: args.wipe,
    dryRun: args.dryRun,
    registryFile: args.registryFile ?? undefined,
  });
  printResult(result);
  return result.ok ? 0 : 1;
}
