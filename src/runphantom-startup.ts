import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LABEL = "com.runphantom.daemon";
const SERVICE = "runphantom.service";

export interface RunPhantomStartupCommand {
  program: string;
  args: string[];
}

export interface RunPhantomStartupOptions {
  command: RunPhantomStartupCommand;
  platform?: NodeJS.Platform;
  homeDir?: string;
  runCommand?: (cmd: string, args: string[]) => { status: number | null; error?: unknown };
}

export interface RunPhantomStartupResult {
  ok: boolean;
  skipped?: boolean;
  message: string;
  file?: string;
}

export interface RunPhantomStartupDisableOptions {
  /** Whether the service was loaded before the caller stopped the daemon, which can end it too. */
  wasLoaded?: boolean;
  platform?: NodeJS.Platform;
  homeDir?: string;
  runCommand?: (cmd: string, args: string[]) => { status: number | null; error?: unknown };
}

export interface RunPhantomStartupStopOptions {
  platform?: NodeJS.Platform;
  userId?: number;
  runCommand?: (cmd: string, args: string[]) => { status: number | null; error?: unknown };
}

function defaultRunCommand(cmd: string, args: string[], timeout?: number): { status: number | null; error?: unknown } {
  const result = spawnSync(cmd, args, { stdio: "ignore", timeout, killSignal: "SIGKILL" });
  return { status: result.status, error: result.error };
}

function writeIfChanged(file: string, content: string): void {
  try {
    if (fs.readFileSync(file, "utf8") === content) return;
  } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function xml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function systemdQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/%/g, "%%")}"`;
}

function launchAgentPlist(homeDir: string, command: RunPhantomStartupCommand): string {
  const logPath = path.join(homeDir, ".runphantom", "runphantom.startup.log");
  const args = [command.program, ...command.args]
    .map((arg) => `    <string>${xml(arg)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(logPath)}</string>
</dict>
</plist>
`;
}

function systemdService(command: RunPhantomStartupCommand): string {
  const execStart = [command.program, ...command.args].map(systemdQuote).join(" ");
  return `[Unit]
Description=Run Phantom local diagnostics daemon

[Service]
ExecStart=${execStart}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`;
}

/** Where the login registration lies, also when there is none yet. Null where it is not supported. */
export function runPhantomStartupFile(platform: NodeJS.Platform, homeDir: string): string | null {
  if (platform === "darwin") return path.join(homeDir, "Library", "LaunchAgents", `${LABEL}.plist`);
  return platform === "linux" ? path.join(homeDir, ".config", "systemd", "user", SERVICE) : null;
}

/** Only asks. A service can still be loaded after its file was deleted by hand. No answer in 5 s counts as not loaded, so that an uninstall goes on. */
export function runPhantomStartupLoaded(opts: RunPhantomStartupStopOptions = {}): boolean {
  const platform = opts.platform ?? process.platform;
  const runCommand = opts.runCommand ?? ((cmd: string, args: string[]) => defaultRunCommand(cmd, args, 5_000));
  if (platform === "darwin") return runCommand("launchctl", ["print", `gui/${opts.userId ?? os.userInfo().uid}/${LABEL}`]).status === 0;
  return platform === "linux" && runCommand("systemctl", ["--user", "is-active", "--quiet", SERVICE]).status === 0;
}

export const NO_STARTUP = "no Run Phantom startup registration to remove";

export function enableRunPhantomStartup(opts: RunPhantomStartupOptions): RunPhantomStartupResult {
  const platform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir ?? os.homedir();
  const runCommand = opts.runCommand ?? defaultRunCommand;

  if (platform === "darwin") {
    const file = path.join(homeDir, "Library", "LaunchAgents", `${LABEL}.plist`);
    fs.mkdirSync(path.join(homeDir, ".runphantom"), { recursive: true });
    writeIfChanged(file, launchAgentPlist(homeDir, opts.command));
    return { ok: true, message: "Run Phantom will start automatically at login.", file };
  }

  if (platform === "linux") {
    const systemctl = runCommand("systemctl", ["--user", "--version"]);
    if (systemctl.status !== 0) {
      return { ok: false, skipped: true, message: "systemd user services are not available on this machine." };
    }

    const file = path.join(homeDir, ".config", "systemd", "user", SERVICE);
    writeIfChanged(file, systemdService(opts.command));

    const reload = runCommand("systemctl", ["--user", "daemon-reload"]);
    if (reload.status !== 0) {
      return { ok: false, message: "failed to reload systemd user services.", file };
    }
    const enable = runCommand("systemctl", ["--user", "enable", SERVICE]);
    if (enable.status !== 0) {
      return { ok: false, message: "failed to enable the Run Phantom user service.", file };
    }

    return { ok: true, message: "Run Phantom will start automatically at login.", file };
  }

  return { ok: false, skipped: true, message: `startup registration is not supported on ${platform}.` };
}

export function stopRunPhantomStartup(opts: RunPhantomStartupStopOptions = {}): RunPhantomStartupResult {
  const platform = opts.platform ?? process.platform;
  const runCommand = opts.runCommand ?? defaultRunCommand;

  if (platform === "darwin") {
    const userId = opts.userId ?? os.userInfo().uid;
    const result = runCommand("launchctl", ["bootout", `gui/${userId}/${LABEL}`]);
    if (result.status === 0) return { ok: true, message: "Run Phantom startup service stopped." };
    return { ok: true, skipped: true, message: "Run Phantom startup service was not running." };
  }

  if (platform === "linux") {
    const systemctl = runCommand("systemctl", ["--user", "--version"]);
    if (systemctl.status !== 0) {
      return { ok: false, skipped: true, message: "systemd user services are not available on this machine." };
    }
    const stop = runCommand("systemctl", ["--user", "stop", SERVICE]);
    if (stop.status === 0) return { ok: true, message: "Run Phantom startup service stopped." };
    return { ok: true, skipped: true, message: "Run Phantom startup service was not running." };
  }

  return { ok: false, skipped: true, message: `startup service stopping is not supported on ${platform}.` };
}

export function disableRunPhantomStartup(opts: RunPhantomStartupDisableOptions = {}): RunPhantomStartupResult {
  const platform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir ?? os.homedir();
  const runCommand = opts.runCommand ?? defaultRunCommand;
  const file = runPhantomStartupFile(platform, homeDir);
  if (!file) return { ok: false, skipped: true, message: `startup registration is not supported on ${platform}.` };
  const registered = fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  const loaded = () => runPhantomStartupLoaded({ platform, runCommand: opts.runCommand });
  // On Linux, `disable --now` refuses a service without its file and leaves it running.
  const stopped = (platform === "darwin" || !registered && loaded()) && !stopRunPhantomStartup({ platform, runCommand }).skipped;
  const done = (): RunPhantomStartupResult => registered ? { ok: true, message: "Run Phantom startup registration removed.", file }
    : stopped || opts.wasLoaded && !loaded() ? { ok: true, message: "Run Phantom startup service stopped." } : { ok: true, skipped: true, message: NO_STARTUP };

  if (platform === "darwin") {
    fs.rmSync(file, { force: true });
    return done();
  }

  const systemctl = runCommand("systemctl", ["--user", "--version"]);
  if (systemctl.status === 0) {
    runCommand("systemctl", ["--user", "disable", "--now", SERVICE]);
  }
  fs.rmSync(file, { force: true });
  if (systemctl.status === 0) {
    const reload = runCommand("systemctl", ["--user", "daemon-reload"]);
    if (reload.status !== 0) {
      return { ok: false, message: "failed to reload systemd user services.", file };
    }
  }
  return done();
}
