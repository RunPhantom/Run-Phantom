import { Database } from "bun:sqlite";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isPortFree } from "./port-check";

interface ProcessFacts {
  /** Never the same for two processes with one pid, and unaffected when the clock is set. */
  identity: string;
  startedAt: number; command: string;
}

const output = (file: string, args: readonly string[]) => new Promise<string>((resolve, reject) => {
  execFile(file, [...args], { encoding: "utf8", timeout: 10_000, windowsHide: true, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }, (error, stdout) => { if (error) reject(error as Error); else resolve(stdout.trim()); });
});

export async function processFacts(pid: number): Promise<ProcessFacts | null> {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Field 22 is the start time in ticks since boot; the name in field 2 may itself contain spaces and brackets.
      const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      const boot = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
      return { identity: `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()} ${ticks}`, startedAt: boot * 1000 + Number(ticks) * 10,
        command: readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim() };
    }
    const windows = process.platform === "win32";
    const line = await (windows ? output("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; "$(([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds()) $($p.CommandLine)"`])
      : output("ps", ["-ww", "-o", "lstart=,command=", "-p", String(pid)]));
    const match = windows ? /^(\d+) (.+)$/s.exec(line) : /^(\w+ +\w+ +\d+ +[\d:]+ +\d+) +(.+)$/s.exec(line);
    if (!match) return null;
    return { identity: match[1], startedAt: windows ? Number(match[1]) : Date.parse(`${match[1]} UTC`), command: match[2].trim() };
  } catch { return null; }
}

interface Signature { identity: string; port: number }
const signatures = (stateDir: string) => path.join(stateDir, "daemons");
const signatureFile = (stateDir: string, pid: number) => path.join(signatures(stateDir), `${pid}.json`);
function readSignature(stateDir: string, pid: number): Signature | null {
  try {
    const { identity, port } = JSON.parse(readFileSync(signatureFile(stateDir, pid), "utf8")) as Partial<Signature>;
    return typeof identity === "string" && typeof port === "number" ? { identity, port } : null;
  } catch { return null; }
}
const signedPids = (stateDir: string): number[] => {
  try { return readdirSync(signatures(stateDir)).flatMap(name => /^[1-9]\d*\.json$/.test(name) ? Number.parseInt(name, 10) : []); } catch { return []; }
};

/** Called by a daemon for itself, so that commands of this profile can tell it from every other process. */
export async function signDaemon(stateDir: string, port: number): Promise<void> {
  let ended = false;
  process.on("exit", () => { ended = true; rmSync(signatureFile(stateDir, process.pid), { force: true }); });
  // A crashed daemon with this pid left a signature that would make this one look like another program.
  rmSync(signatureFile(stateDir, process.pid), { force: true });
  for (const pid of signedPids(stateDir)) if (!processAlive(pid)) rmSync(signatureFile(stateDir, pid), { force: true });
  const facts = await processFacts(process.pid);
  if (!facts || ended) return;
  mkdirSync(signatures(stateDir), { recursive: true, mode: 0o700 });
  writeFileSync(signatureFile(stateDir, process.pid), JSON.stringify({ identity: facts.identity, port } satisfies Signature), { mode: 0o600 });
}

async function isSigned(stateDir: string, pid: number, signature: Signature | null): Promise<boolean> {
  return signature !== null && processAlive(pid) && (await processFacts(pid))?.identity === signature.identity;
}

/** Whether the live process with a recorded pid is this profile's daemon. Null when that cannot be known. */
async function isRecordedDaemon(stateDir: string, pid: number): Promise<boolean | null> {
  const facts = await processFacts(pid), signature = readSignature(stateDir, pid);
  if (!facts) return null;
  if (signature) return facts.identity === signature.identity;
  // A daemon of an older version signs nothing, and a new one signs only once it listens.
  if (!/(^|[\s"])serve(\s|"|$)/.test(facts.command)) return false;
  // Start times are only reported to the second on some platforms.
  try { return facts.startedAt <= statSync(pidFile(stateDir)).mtimeMs + 2_000 ? true : null; } catch { return null; }
}

/** The lock file beside a database, which need not exist. Throws when its folder does not. */
function daemonLock(databasePath: string): string {
  const file = path.join(realpathSync(path.dirname(databasePath)), path.basename(databasePath));
  try { return `${realpathSync(file)}.hook-owner.lock`; } catch { return `${file}.hook-owner.lock`; }
}
/** A daemon holds an exclusive lock beside its database for as long as it lives, whatever its profile, port or pid. */
export function databaseInUse(databasePath: string): boolean {
  let lock: Database | undefined;
  try {
    const file = daemonLock(databasePath);
    if (!existsSync(file)) return false;
    lock = new Database(file, { readwrite: true, create: false });
    lock.exec("PRAGMA busy_timeout=0"); lock.exec("BEGIN EXCLUSIVE"); lock.exec("ROLLBACK");
    return false;
  } catch (error) { return (error as { code?: string }).code === "SQLITE_BUSY"; } finally { lock?.close(); }
}

/**
 * Takes the lock of a daemon, so that none can start to use the database until `release`. Null when one uses it.
 * The lock file needs no database: a daemon creates both. It goes with `release` when it was not there before, or when `remove` is set.
 */
export function holdDatabase(databasePath: string): { release(remove?: boolean): void } | null {
  let file: string;
  try { file = daemonLock(databasePath); } catch { return { release() {} }; }
  const existed = existsSync(file), lock = new Database(file, { readwrite: true, create: true });
  try { lock.exec("PRAGMA busy_timeout=0"); lock.exec("BEGIN EXCLUSIVE"); }
  catch (error) { lock.close(); if ((error as { code?: string }).code === "SQLITE_BUSY") return null; throw error; }
  return { release(remove = !existed) {
    const drop = () => { try { rmSync(file, { force: true }); } catch { /* It is empty and harmless. */ } };
    // It goes while it is held, or the lock of a daemon that takes it next would go. Windows removes no open file, so there it goes afterwards.
    if (remove && process.platform !== "win32") drop();
    lock.close();
    if (remove && process.platform === "win32") drop();
  } };
}

/** Whether a process is writing to the database at this moment, as a daemon does while it updates it. */
export function databaseBeingUpdated(databasePath: string): boolean {
  let database: Database | undefined;
  try {
    database = new Database(databasePath, { readwrite: true, create: false });
    database.exec("PRAGMA busy_timeout=0"); database.exec("BEGIN IMMEDIATE"); database.exec("ROLLBACK");
    return false;
  } catch (error) { return (error as { code?: string }).code === "SQLITE_BUSY"; } finally { database?.close(); }
}

/** Windows can keep the files of a process open for a moment after it has ended. */
export async function databaseReleased(databasePath: string, timeoutMs = 3_000): Promise<boolean> {
  for (const deadline = Date.now() + timeoutMs; databaseInUse(databasePath);) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return true;
}
/** For the same reason, a file that cannot be removed yet is tried again for a while. */
export async function removeReleased(target: string, timeoutMs = 3_000): Promise<void> {
  for (const deadline = Date.now() + timeoutMs; ;) {
    try { rmSync(target, { recursive: true, force: true }); return; }
    catch (error) {
      if (process.platform !== "win32" || !["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "") || Date.now() >= deadline) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

const databaseCode = (error: unknown): string | null => /^SQLITE_[A-Z_]{2,40}$/.exec(String((error as { code?: unknown } | null)?.code))?.[0] ?? null;
/** For the same reason, a database that is still locked or cannot be opened yet is tried again for a while. An error of another kind is thrown at once. */
export async function whenDatabaseReleased<T>(work: () => Promise<T>, timeoutMs = 3_000): Promise<T> {
  for (const deadline = Date.now() + timeoutMs; ;) {
    try { return await work(); }
    catch (error) { if (!/^SQLITE_(?:BUSY|LOCKED|CANTOPEN|IOERR)/.test(databaseCode(error) ?? "") || Date.now() >= deadline) throw error; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
/** Only the code: the message of an error can hold a path or captured text. */
export const databaseReason = (error: unknown): string => { const code = databaseCode(error); return code ? ` (${code})` : ""; };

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
  try { process.kill(pid, 0); } catch { return false; }
  // A container without an init process keeps the entry of a process that has ended.
  try { return process.platform !== "linux" || !/^\d+ \(.*\) Z /s.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return true; }
}

/** What /health says, `false` if another kind of service answers, or null if nothing does. */
export async function getRunPhantomHealth(port: number): Promise<{ pid?: number } | false | null> {
  // Bun would ask even this through a proxy from the environment.
  const name = process.env.no_proxy === undefined ? "NO_PROXY" : "no_proxy", listed = process.env[name]?.trim();
  if (listed !== "*" && !listed?.split(",").includes("127.0.0.1")) process.env[name] = [...listed ? [listed] : [], "127.0.0.1"].join(",");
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
  /** The recorded pid is alive and may be a daemon, but could not be confirmed. */
  strayPid: number | null;
}

/**
 * The one rule for daemon pids: a pid is kept, reported or signalled only if this returns it as `pid`. The launcher
 * additionally records the child it spawned. What /health claims is never proof, and its silence is never disproof.
 */
export async function findRecordedDaemon(stateDir: string, foundPort?: number): Promise<RecordedDaemon> {
  const recorded = readPid(stateDir), port = foundPort ?? readPort(stateDir);
  if (recorded && processAlive(recorded)) {
    const confirmed = await isRecordedDaemon(stateDir, recorded);
    if (confirmed) return { pid: recorded, doubt: null, strayPid: null };
    if (confirmed === null) return { pid: null, doubt: `pid ${recorded} could not be confirmed as this profile's daemon and may belong to another program`, strayPid: recorded };
  }
  if (!port) return { pid: null, doubt: null, strayPid: null };
  // A foreground daemon has no pid file.
  for (const pid of signedPids(stateDir)) {
    const signature = readSignature(stateDir, pid);
    if (signature?.port === port && await isSigned(stateDir, pid, signature)) return { pid, doubt: null, strayPid: null };
  }
  const health = await getRunPhantomHealth(port), doubtful = health || (health === null && !await isPortFree(port));
  return { pid: null, doubt: doubtful ? `something answers on :${port}, but it could not be confirmed as this profile's daemon` : null, strayPid: null };
}
