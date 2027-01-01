import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { processAlive, processFacts } from "./daemon-process";

/**
 * The replay agents that Run Phantom started, one file per process. The command line starts some and the daemon starts others, and they
 * outlive both, so memory alone cannot tell which process Run Phantom may stop.
 */
interface StartedAgent { eventName: string; identity: string }
export const startedAgentsDir = (stateDir: string) => path.join(stateDir, "replay-agents");
const recordFile = (stateDir: string, pid: number) => path.join(startedAgentsDir(stateDir), `${pid}.json`);

export async function rememberStartedAgent(stateDir: string, eventName: string, pid: number): Promise<void> {
  const facts = await processFacts(pid);
  if (!facts) return;
  fs.mkdirSync(startedAgentsDir(stateDir), { recursive: true, mode: 0o700 });
  fs.writeFileSync(recordFile(stateDir, pid), JSON.stringify({ eventName, identity: facts.identity } satisfies StartedAgent), { mode: 0o600 });
}

function startedAgents(stateDir: string): Array<StartedAgent & { pid: number }> {
  let names: string[];
  try { names = fs.readdirSync(startedAgentsDir(stateDir)); } catch { return []; }
  return names.flatMap(name => {
    if (!/^[1-9]\d*\.json$/.test(name)) return [];
    try {
      const { eventName, identity } = JSON.parse(fs.readFileSync(path.join(startedAgentsDir(stateDir), name), "utf8")) as Partial<StartedAgent>;
      return typeof eventName === "string" && typeof identity === "string" ? [{ eventName, identity, pid: Number.parseInt(name, 10) }] : [];
    } catch { return []; }
  });
}

const windows = process.platform === "win32";
/** The agent leads its own process group, so what a package manager started for it is included. */
function groupAlive(pid: number): boolean {
  if (windows) return processAlive(pid);
  try { process.kill(-pid, 0); return true; } catch { return false; }
}
function signalGroup(pid: number, signal: NodeJS.Signals): void {
  if (windows) { spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }); return; }
  try { process.kill(-pid, signal); } catch { /* It has ended. */ }
}
async function ended(pid: number, ms: number): Promise<boolean> {
  for (const deadline = Date.now() + ms; groupAlive(pid);) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return true;
}

/**
 * Whether something answers while this agent and all it started are paused. Then the answer comes from another process, whatever port it
 * holds and however long either of them takes to start. Windows cannot pause a process, so nothing is known there.
 */
export async function answersWithout(pid: number, probe: () => Promise<boolean>): Promise<boolean> {
  if (windows) return false;
  signalGroup(pid, "SIGSTOP");
  try { return await probe(); } finally { signalGroup(pid, "SIGCONT"); }
}

export interface StoppedAgents { stopped: Array<{ eventName: string; pid: number }>; running: Array<{ eventName: string; pid: number }> }
/** Stops the agents that Run Phantom started, or only those with this name or process ID. A number that now belongs to another process is left alone. */
export async function stopStartedAgents(stateDir: string, only?: string | number): Promise<StoppedAgents> {
  const result: StoppedAgents = { stopped: [], running: [] };
  await Promise.all(startedAgents(stateDir).filter(({ eventName, pid }) => only === undefined || eventName === only || pid === only).map(async ({ eventName, identity, pid }) => {
    if ((await processFacts(pid))?.identity === identity) {
      signalGroup(pid, "SIGTERM");
      if (!await ended(pid, 3_000)) signalGroup(pid, "SIGKILL");
      if (!await ended(pid, 2_000)) { result.running.push({ eventName, pid }); return; }
      result.stopped.push({ eventName, pid });
    }
    fs.rmSync(recordFile(stateDir, pid), { force: true });
  }));
  if (only === undefined) try { fs.rmdirSync(startedAgentsDir(stateDir)); } catch { /* Absent, or an agent is still running. */ }
  return result;
}

/** For a dry run. */
export async function listStartedAgents(stateDir: string): Promise<Array<{ eventName: string; pid: number }>> {
  const all = await Promise.all(startedAgents(stateDir).map(async ({ eventName, identity, pid }) => (await processFacts(pid))?.identity === identity ? [{ eventName, pid }] : []));
  return all.flat();
}
