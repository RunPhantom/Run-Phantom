import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { isPortFree } from "./port-check";

interface ProcessFacts { startedAt: number; command: string }

function processFacts(pid: number): ProcessFacts | null {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Field 22 is the start time in ticks since boot; the name in field 2 may itself contain spaces and brackets.
      const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
      const boot = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
      return { startedAt: boot * 1000 + ticks * 10, command: readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim() };
    }
    const [file, args] = process.platform === "win32"
      ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; "$(([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()) $($p.CommandLine)"`]] as const
      : ["ps", ["-ww", "-o", "lstart=,command=", "-p", String(pid)]] as const;
    const result = spawnSync(file, [...args], { encoding: "utf8", timeout: 10_000, windowsHide: true, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
    if (result.status !== 0) return null;
    const line = result.stdout.trim();
    const match = process.platform === "win32" ? /^(\d+) (.+)$/s.exec(line) : /^(\w+ +\w+ +\d+ +[\d:]+ +\d+) +(.+)$/s.exec(line);
    if (!match) return null;
    return { startedAt: process.platform === "win32" ? Number(match[1]) : Date.parse(`${match[1]} UTC`), command: match[2].trim() };
  } catch { return null; }
}

/** Whether `pid` runs the daemon command and, if `record` names it, already did when that file was written. */
function isDaemon(pid: number, record?: string): boolean {
  const facts = processFacts(pid);
  if (!facts || !/\bserve"?$/.test(facts.command)) return false;
  // Start times are only reported to the second on some platforms.
  try { return !record || facts.startedAt <= statSync(record).mtimeMs + 2_000; } catch { return false; }
}

export const pidFile = (stateDir: string) => path.join(stateDir, "runphantom.pid");
export const portFile = (stateDir: string) => path.join(stateDir, "runphantom.port");

function readNumber(file: string, max: number): number | null {
  try {
    const value = Number(readFileSync(file, "utf8").trim());
    return Number.isInteger(value) && value > 0 && value <= max ? value : null;
  } catch { return null; }
}
export const readPid = (stateDir: string) => readNumber(pidFile(stateDir), Number.MAX_SAFE_INTEGER);
export const readPort = (stateDir: string) => readNumber(portFile(stateDir), 65535);

export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** What /health says, `false` if another kind of service answers, or null if nothing does. */
export async function getRunPhantomHealth(port: number): Promise<{ pid?: number } | false | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) });
    const body = await res.json().catch(() => null) as { service?: string; pid?: number } | null;
    return res.ok && body?.service === "runphantom" ? body : false;
  } catch { return null; }
}

export interface RecordedDaemon {
  /** Confirmed as this profile's daemon. */
  pid: number | null;
  /** Why something the record leads to may still be a daemon, although it could not be confirmed. */
  doubt: string | null;
  /** The recorded pid is alive but unconfirmed, so it may be any program. */
  strayPid: number | null;
}

/**
 * The one rule for daemon pids: a pid is kept, reported or signalled only if this returns it as `pid`. The launcher
 * additionally records the child it spawned. What /health claims is never proof, and its silence is never disproof.
 */
export async function findRecordedDaemon(stateDir: string, foundPort?: number): Promise<RecordedDaemon> {
  const recorded = readPid(stateDir), port = foundPort ?? readPort(stateDir);
  if (recorded && processAlive(recorded)) {
    return isDaemon(recorded, pidFile(stateDir)) ? { pid: recorded, doubt: null, strayPid: null }
      : { pid: null, doubt: `pid ${recorded} could not be confirmed as this profile's daemon and may belong to another program`, strayPid: recorded };
  }
  const health = port ? await getRunPhantomHealth(port) : false;
  // A foreground daemon leaves only the port file. Beside a dead pid, whatever answers there is not known to be ours.
  if (!recorded && health && health.pid && processAlive(health.pid) && isDaemon(health.pid)) return { pid: health.pid, doubt: null, strayPid: null };
  const doubtful = health || (health === null && !await isPortFree(port!));
  return { pid: null, doubt: doubtful ? `something answers on :${port}, but it could not be confirmed as this profile's daemon` : null, strayPid: null };
}
