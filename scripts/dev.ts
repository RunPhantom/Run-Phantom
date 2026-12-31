#!/usr/bin/env bun
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPortAnswering, isPortFree } from "../src/port-check";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const DEFAULT_DAEMON_PORT = 5947;
const DEFAULT_UI_PORT = 5948;
const MAX_PORT = 65535;

export interface DevPorts { daemon: number; ui: number; notes: string[] }

/** A problem the person can fix; printed without a stack trace. */
export class DevStartError extends Error {}

export interface PortProbe {
  isFree(port: number): Promise<boolean>;
  isRunPhantom(port: number): Promise<boolean>;
}

const systemPorts: PortProbe = {
  // Vite listens on `localhost`, which can resolve to ::1 while the daemon uses 127.0.0.1.
  isFree: async port => await isPortFree(port) && await isPortFree(port, "localhost") && !await isPortAnswering(port),
  isRunPhantom: async port => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) });
      return (await response.json() as { service?: unknown }).service === "runphantom";
    } catch { return false; }
  },
};

function requestedPort(env: NodeJS.ProcessEnv, name: string): number | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  const port = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(port >= 1 && port <= MAX_PORT)) throw new DevStartError(`${name} must be a port number from 1 to ${MAX_PORT}, not "${raw}".`);
  return port;
}

/**
 * Settles both ports before anything starts. The UI proxies to the daemon and the daemon only
 * accepts changes from the UI's port, so each process has to be told the port the other one got.
 */
export async function chooseDevPorts(env: NodeJS.ProcessEnv = process.env, probe: PortProbe = systemPorts): Promise<DevPorts> {
  const requestedDaemon = requestedPort(env, "RUNPHANTOM_PORT");
  const requestedUi = requestedPort(env, "RUNPHANTOM_UI_PORT");
  if (requestedDaemon !== null && requestedDaemon === requestedUi) {
    throw new DevStartError(`RUNPHANTOM_PORT and RUNPHANTOM_UI_PORT are both ${requestedDaemon}. Give the daemon and the UI different ports.`);
  }
  const notes: string[] = [];
  const choose = async (label: string, name: string, requested: number | null, fallback: number, taken: number | null) => {
    const wanted = requested ?? fallback;
    if (wanted !== taken && await probe.isFree(wanted)) return wanted;
    if (requested !== null) throw new DevStartError(`Port ${wanted} (${name}) is in use by another program. Stop that program or set ${name} to a free port.`);
    for (let port = wanted + 1; port <= MAX_PORT; port++) {
      if (port === taken || port === DEFAULT_UI_PORT || !await probe.isFree(port)) continue;
      notes.push(`Port ${wanted} is in use by another program, so the ${label} uses ${port}.`);
      return port;
    }
    throw new DevStartError(`No free port for the ${label} above ${wanted}. Set ${name} to a free port.`);
  };

  const daemonPort = requestedDaemon ?? DEFAULT_DAEMON_PORT;
  // Two daemons cannot share a database, so a second one needs its own file as well as its own port.
  if (await probe.isRunPhantom(daemonPort) && (requestedDaemon !== null || !env.RUNPHANTOM_DB_PATH?.trim())) {
    throw new DevStartError([
      `Run Phantom is already running on port ${daemonPort}.`,
      "",
      "  If `bun run dev` is open in another terminal, use that one or stop it with Ctrl-C.",
      `  If it runs in the background, stop it with: ${requestedDaemon === null ? "" : `RUNPHANTOM_PORT=${daemonPort} `}bun x runphantom-dev stop`,
      "  To run a second copy, set RUNPHANTOM_PORT, RUNPHANTOM_UI_PORT and RUNPHANTOM_DB_PATH to unused values.",
    ].join("\n"));
  }
  const daemon = await choose("daemon", "RUNPHANTOM_PORT", requestedDaemon, DEFAULT_DAEMON_PORT, requestedUi);
  const ui = await choose("UI", "RUNPHANTOM_UI_PORT", requestedUi, DEFAULT_UI_PORT, daemon);
  return { daemon, ui, notes };
}

export function devCommands(repoRoot: string, { daemon, ui }: Pick<DevPorts, "daemon" | "ui">) {
  const ports = { RUNPHANTOM_PORT: String(daemon), RUNPHANTOM_UI_PORT: String(ui) };
  return [
    // Run links built from the daemon origin (the examples' "Open in Run Phantom")
    // are forwarded here while app/dist is not built.
    { label: "daemon", cmd: [process.execPath, "--watch", "src/index.ts", "serve"], cwd: repoRoot, env: { ...ports, RUNPHANTOM_DEV_UI_ORIGIN: `http://localhost:${ui}` } },
    { label: "UI", cmd: [process.execPath, "x", "vite", "--force"], cwd: path.join(repoRoot, "app"), env: { ...ports, BROWSERSLIST_IGNORE_OLD_DATA: "1" } },
  ];
}

const answers = async (url: string) => {
  try { return (await fetch(url, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
};

/** Printed last, once both processes answer, so the address to open is the final thing on screen. */
async function announceReady({ daemon, ui }: DevPorts, stopped: () => boolean): Promise<void> {
  while (!stopped()) {
    if (await answers(`http://127.0.0.1:${daemon}/health`) && await answers(`http://localhost:${ui}/`)) {
      if (!stopped()) console.log(`\nRun Phantom is ready.\n\n  Open         http://localhost:${ui}\n  Send traces  http://127.0.0.1:${daemon}/v1/traces\n  Stop         Ctrl-C\n`);
      return;
    }
    await Bun.sleep(100);
  }
}

export async function runDev(
  commands: { label: string; cmd: string[]; cwd: string; env?: Record<string, string> }[],
  shutdownTimeout = 5_000,
  whenStarted?: (stopped: () => boolean) => Promise<void>,
): Promise<void> {
  const processes: { label: string; process: Bun.Subprocess }[] = [];
  const useProcessGroups = process.platform !== "win32";
  const signalChild = (child: Bun.Subprocess, signal: NodeJS.Signals) => {
    try {
      if (useProcessGroups) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch { /* already stopped */ }
  };
  const isRunning = (child: Bun.Subprocess) => {
    if (!useProcessGroups) return child.exitCode === null;
    try { process.kill(-child.pid, 0); return true; } catch { return false; }
  };

  let stopping = false;
  const stop = async (signal: NodeJS.Signals, exitCode: number) => {
    if (stopping) return;
    stopping = true;
    for (const child of processes) signalChild(child.process, signal);
    const deadline = Date.now() + shutdownTimeout;
    // A launcher can exit before its descendants, so wait on the entire group.
    while (processes.some(child => isRunning(child.process)) && Date.now() < deadline) {
      await Bun.sleep(Math.min(25, Math.max(0, deadline - Date.now())));
    }
    for (const child of processes) signalChild(child.process, "SIGKILL");
    await Promise.allSettled(processes.map(child => child.process.exited));
    process.exit(exitCode);
  };

  process.on("SIGINT", () => void stop("SIGINT", 0));
  process.on("SIGTERM", () => void stop("SIGTERM", 0));

  try {
    for (const command of commands) {
      const child = Bun.spawn({
        cmd: command.cmd,
        cwd: command.cwd,
        env: { ...process.env, ...command.env },
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
        // Keep descendants addressable after their immediate parent exits.
        detached: useProcessGroups,
      });
      processes.push({ label: command.label, process: child });
    }

    void whenStarted?.(() => stopping);
    const first = await Promise.race(processes.map(async child => ({
      label: child.label,
      exitCode: await child.process.exited,
    })));
    if (!stopping) {
      console.error(`[dev] ${first.label} exited with code ${first.exitCode}`);
      await stop("SIGTERM", first.exitCode ?? 1);
    }
  } catch (error) {
    console.error("[dev] startup failed", error);
    await stop("SIGTERM", 1);
  }
}

/** Loopback requests must not go through HTTP_PROXY: a proxy cannot reach this machine's ports. */
export function withLoopbackDirect(env: NodeJS.ProcessEnv): string {
  return [...new Set([env.no_proxy, env.NO_PROXY]), "localhost", "127.0.0.1"].filter(Boolean).join(",");
}

async function main(): Promise<void> {
  process.env.NO_PROXY = process.env.no_proxy = withLoopbackDirect(process.env);
  let ports: DevPorts;
  try { ports = await chooseDevPorts(); }
  catch (error) {
    if (!(error instanceof DevStartError)) throw error;
    console.error(`\n${error.message}\n`);
    process.exit(1);
  }
  for (const note of ports.notes) console.log(note);
  console.log("Starting Run Phantom…");
  await runDev(devCommands(REPO_ROOT, ports), 5_000, stopped => announceReady(ports, stopped));
}

if (import.meta.main) void main();
