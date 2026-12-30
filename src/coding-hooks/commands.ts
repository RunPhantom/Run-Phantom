import { constants, Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { closeDb, getDbPath, getDrizzleDb } from "../db";
import { capabilityOwnerKey } from "./capability";
import { executeHookManagement, parseHookManagementCommand, type HookManagementCommand } from "./configuration";
import { ClaudeHookManagement, installationIdForSettings } from "./management";
import { CodingHookStore } from "./store";
import { parseTransitionV2 } from "./context-v2";
import { hookVendorForSettings } from "./shared";
import { IS_PACKAGED_RUNTIME } from "../version";
import { HookRefusal, hookDigest, isHex } from "./protocol";

const HOOKS_USAGE = "usage: runphantom hooks install|uninstall|doctor|unregister claude|cursor [--global|--local] [--cwd PATH] [--full --consent-full]\n       runphantom hooks install|doctor|uninstall codex --local --cwd PATH [--full --consent-full] [--port PORT]";
/** The daemon refuses these paths too, but only with a status code. */
function requireProjectFolder(workspace: string): void {
  let real: string;
  try { real = realpathSync(workspace); } catch { throw new Error(`Project folder not found: ${workspace}\nPass your project's absolute path with --cwd. Nothing was changed.`); }
  if (!statSync(real).isDirectory()) throw new Error(`Not a folder: ${workspace}\nPass your project's absolute path with --cwd. Nothing was changed.`);
  if (process.platform !== "win32" && real !== workspace) throw new Error(`${workspace} goes through a symlink. Use the real path instead: --cwd ${real}`);
}
function command(argv: string[]): HookManagementCommand {
  const action = argv[0]; if (!["install", "uninstall", "doctor", "unregister"].includes(action) || !["claude", "cursor"].includes(argv[1])) throw new Error(HOOKS_USAGE);
  let scope = "global", workspace = process.cwd(), captureMode = "metadata", fullConsent = false;
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--global") scope = "global";
    else if (argv[i] === "--local") scope = "local";
    else if (argv[i] === "--cwd" && argv[i + 1]) workspace = path.resolve(argv[++i]);
    else if (argv[i] === "--full") captureMode = "full";
    else if (argv[i] === "--consent-full") fullConsent = true;
    else throw new Error(`unknown hooks argument: ${argv[i]}\n${HOOKS_USAGE}`);
  }
  if (captureMode === "full" && (scope !== "local" || !fullConsent)) throw new Error("Recording prompts and replies needs all three flags: --local --full --consent-full");
  if (action === "install" || action === "doctor") requireProjectFolder(workspace);
  return parseHookManagementCommand({ action, scope, workspace, captureMode, fullConsent, ...(argv[1] === "cursor" ? { vendor: "cursor" } : {}) });
}
function managementPort(): number {
  let raw = process.env.RUNPHANTOM_PORT;
  if (!raw) try { raw = readFileSync(path.join(os.homedir(), ".runphantom/runphantom.port"), "utf8").trim(); } catch { raw = "5947"; }
  if (!raw || !/^[1-9][0-9]{0,4}$/.test(raw) || Number(raw) > 65535) throw new Error("invalid configured daemon port"); return Number(raw);
}
export type HookDaemonStarter = () => Promise<{ port: number }>;
const refused = (error: unknown) => error instanceof Error && "code" in error && ["ECONNREFUSED", "ConnectionRefused"].includes(String(error.code));
async function postHookManagement(port: number, ownerKey: string, input: unknown): Promise<unknown> {
  const timer = new AbortController(), timeout = setTimeout(() => timer.abort(), 3000);
  try {
    let response: Response;
    try { response = await fetch(`http://127.0.0.1:${port}/api/coding-hooks/claude/manage`, { method: "POST", headers: { "content-type": "application/json", "x-runphantom-hook-owner": ownerKey }, body: JSON.stringify(input), redirect: "error", signal: timer.signal }); }
    catch (error) { if (!timer.signal.aborted && refused(error)) throw error; throw new Error("Hook management daemon unavailable; current authority was not changed"); }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Hook management refused (${response.status})`); }
    if (!response.body) throw new Error("Hook management response unavailable");
    const reader = response.body.getReader(), chunks: Uint8Array[] = []; let bytes = 0;
    try { for (;;) { const next = await reader.read(); if (next.done) break; bytes += next.value.byteLength; if (bytes > 16384) throw new Error("Hook management response limit"); chunks.push(next.value); }
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)));
    } finally { await reader.cancel().catch(() => {}); }
  } finally { clearTimeout(timeout); }
}
async function submitHookManagement(input: unknown, offline?: (startFailure?: string) => Promise<unknown>, start?: HookDaemonStarter): Promise<unknown> {
  const ownerKey = capabilityOwnerKey(realpathSync(getDrizzleDb().$client.filename));
  try { return await postHookManagement(managementPort(), ownerKey, input); }
  catch (error) {
    if (!refused(error)) throw error;
    if (!offline) throw new Error("Hook management daemon unavailable; current authority was not changed");
  }
  // Only the running owner can grant capture, so start it rather than writing settings it would have to redo.
  let startFailure: string | undefined;
  if (start) {
    let port: number | undefined;
    try { port = (await start()).port; } catch (error) { startFailure = error instanceof Error ? error.message : "start failed"; }
    if (port !== undefined) {
      try { return await postHookManagement(port, ownerKey, input); }
      catch (error) { if (!refused(error)) throw error; startFailure = `nothing answered on :${port}`; }
    }
  }
  // Offline configuration is deliberately disabled and cannot begin or borrow daemon ownership.
  return offline(startFailure);
}
export async function manageClaudeHooks(input: HookManagementCommand, start?: HookDaemonStarter): Promise<unknown> {
  input = parseHookManagementCommand(input);
  return submitHookManagement(input, async startFailure => {
    try { return await executeHookManagement(new ClaudeHookManagement(new CodingHookStore(getDrizzleDb().$client)), input); }
    catch (error) {
      if (input.action === "install" && error instanceof HookRefusal && error.reason === "inactive") throw new Error(`Run Phantom is not running${startFailure ? ` and could not be started (${startFailure})` : ""}, and hooks can only be installed once it has run on this profile. Run \`runphantom start\`, then retry. Hook settings were not changed`);
      throw error;
    }
  }, input.action === "install" && process.platform !== "win32" && !process.env.RUNPHANTOM_SKIP_START ? start : undefined);
}
/** Current CAS is read from the selected profile; only the running owner can grant activation. */
export async function manageClaudeContextActivation(installationIds: string[]): Promise<unknown> {
  if (!Array.isArray(installationIds) || !installationIds.length || installationIds.length > 64 || installationIds.some(id => !isHex(id, 32)) || new Set(installationIds).size !== installationIds.length) throw new Error("Invalid selected hook installations");
  const ids = [...installationIds].sort(), db = getDrizzleDb().$client, store = new CodingHookStore(db, {}, undefined, { contextTransport: true });
  const owner = db.query("SELECT CASE WHEN length(generation)=32 THEN generation END generation FROM coding_hook_owner WHERE id=1").get() as { generation: string } | null;
  if (!owner || !isHex(owner.generation, 32)) throw new Error("Hook management daemon unavailable; current authority was not changed");
  const input = { action: "activate-context-v2", installationIds: ids, expectedOwnerGeneration: owner.generation, expectedInstallations: ids.map(id => {
    const installed = store.readInstallation(id); if (!installed) throw new Error("Unknown selected hook installation");
    return { installationId: id, generation: installed.row.generation, configSha256: installed.row.config_sha256, catalogSha256: hookDigest(installed.row.data!) };
  }) };
  parseTransitionV2(JSON.stringify(input));
  return submitHookManagement(input);
}
function activationIds(argv: string[]): string[] {
  if (argv[1] !== "claude" || argv.length < 4 || argv.length > 130 || argv.length % 2) throw new Error("usage: runphantom hooks activate-context-v2 claude --installation-id HEX32 [--installation-id HEX32]");
  const ids: string[] = [];
  for (let offset = 2; offset < argv.length; offset += 2) { if (argv[offset] !== "--installation-id" || !isHex(argv[offset + 1], 32)) throw new Error("Invalid selected hook installations"); ids.push(argv[offset + 1]); }
  return ids;
}
/** Names the install command when `doctor` failed because this scope was never installed; null for any other failure. */
async function missingInstallation(argv: string[]): Promise<string | null> {
  let input: HookManagementCommand;
  try { input = command(argv); } catch { return null; }
  const global = input.scope === "global", home = realpathSync(os.homedir()), vendor = argv[1];
  let id: string;
  if (vendor === "cursor") id = (await import("./cursor-install")).cursorInstallationId(input.scope, path.join(global ? home : input.workspace, ".cursor/hooks.json"));
  else id = installationIdForSettings(input.scope, global ? path.join(path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude")), "settings.json") : path.join(input.workspace, ".claude/settings.local.json"));
  const installed = new CodingHookStore(getDrizzleDb().$client).readInstallation(id);
  if (installed && (!global || installed.registrations.some(value => value.registeredWorkspace === input.workspace))) return null;
  const absent = `No ${vendor} hooks are installed for this project.`;
  if (process.platform === "win32") return `${absent} Session capture is not available on Windows.`;
  return `${absent} Add them with:\n  ${IS_PACKAGED_RUNTIME ? "runphantom" : "bun x runphantom-dev"} hooks install ${vendor} --${input.scope} --cwd '${input.workspace.replace(/'/g, "'\\''")}'`;
}
export async function cmdCodingHooks(argv: string[], start?: HookDaemonStarter): Promise<number> {
  if (["-h", "--help", "help"].includes(argv[0])) { console.log(HOOKS_USAGE); return 0; }
  if (argv[1] === "codex") {
    const { cmdCodexHooks } = await import("./codex-install");
    return cmdCodexHooks(argv);
  }
  try { console.log(JSON.stringify(await (argv[0] === "activate-context-v2" ? manageClaudeContextActivation(activationIds(argv)) : manageClaudeHooks(command(argv), start)))); return 0; }
  catch (error) {
    // An unreadable database fails this lookup too; the original error is then the one to show.
    const missing = argv[0] === "doctor" ? await missingInstallation(argv).catch(() => null) : null;
    if (missing) console.error(missing);
    else console.error(error instanceof Error ? error.message : "Hook management unavailable");
    return 64;
  }
  finally { closeDb(); }
}
/** Opening a database the usual way can write to its folder. Only a log with changes that are not in the file yet needs that. */
function openUntouched(file: string): Database {
  if ((statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0) return new Database(file, { readonly: true });
  return new Database(`${pathToFileURL(file).href}?immutable=1`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
}

/** Existing uninstall must revoke owned hook policies before deleting the binary or local state. */
export async function removeConfiguredClaudeHooks(databasePath = getDbPath(), countOnly = false): Promise<number> {
  if (!existsSync(databasePath)) return 0;
  const file = realpathSync(databasePath);
  const db = countOnly ? openUntouched(file) : new Database(file, { create: false, readwrite: true });
  try {
    if (!db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='coding_hook_installations'").get()) return 0;
    const manager = new ClaudeHookManagement(new CodingHookStore(db));
    const rows = db.query("SELECT id FROM coding_hook_installations ORDER BY id LIMIT 65").all() as { id: string }[]; if (rows.length > 64) throw new Error("Hook installation quota");
    if (countOnly) return rows.length;
    for (const row of rows) {
      const installed = manager.store.readInstallation(row.id);
      const selected = installed && hookVendorForSettings(installed.binding.settingsPath) === "cursor" ? manager.forPlatform((await import("./cursor-install")).CURSOR_PLATFORM) : manager;
      if ((await selected.uninstall(row.id)).status !== "removed") throw new Error("Uncertain hook configuration ownership");
    }
    return rows.length;
  } finally { db.close(true); }
}
