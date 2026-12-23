import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { RUN_ID_VARIABLE } from "./command-environment";
import { holdProcessTree, prepareProcessTree, type HeldTree } from "./command-windows-job";

const POLL_MS = 50;
const TIMES = {
  /** How long a process may take to end by itself after it was asked to. */
  graceMs: 3_000,
  /** A background exporter may still be sending the trace when the command itself has ended. */
  leftoverMs: 5_000,
};

export type Exit = { started: false; reason: string } | { started: true; exitCode: number | null; signal: string | null; leftovers: boolean };

/**
 * Finds the program without a shell, so nothing in the arguments or the input is ever interpreted. Returns the path to
 * start, or why it cannot be started.
 */
export function findProgram(name: string, cwd: string, env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): { path: string } | { problem: string } {
  const windows = platform === "win32", search = env[Object.keys(env).find(key => windows ? key.toUpperCase() === "PATH" : key === "PATH") ?? "PATH"] ?? "";
  const runnable = (file: string) => { try { if (!statSync(file).isFile()) return false; if (!windows) accessSync(file, constants.X_OK); return true; } catch { return false; } };
  const direct = name.includes("/") || windows && name.includes("\\");
  const places = direct ? [path.resolve(cwd, name)] : search.split(windows ? ";" : ":").filter(Boolean).map(directory => path.resolve(cwd, directory, name));
  if (!windows) {
    const found = places.find(runnable);
    return found ? { path: found } : { problem: direct ? `${name} does not exist or cannot be executed.` : `The program ${name} was not found on your PATH.` };
  }
  const program = /\.(?:exe|com)$/i, script = /\.(?:cmd|bat|ps1)$/i;
  const found = places.flatMap(place => program.test(place) ? [place] : [`${place}.exe`, `${place}.com`]).find(runnable);
  if (found) return { path: found };
  return places.flatMap(place => script.test(place) ? [place] : [`${place}.cmd`, `${place}.bat`, `${place}.ps1`]).some(runnable)
    ? { problem: `${name} is a script that Windows runs only through a shell, and a shell could change your arguments. Name the program itself, such as bun or node.` }
    : { problem: `The program ${name} was not found.` };
}

/** In a container the first process may never collect ended ones, and a group of those would look alive for ever. */
function onlyEnded(group: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      let stat: string;
      try { stat = readFileSync(`/proc/${entry}/stat`, "utf8"); } catch { continue; }
      // The name comes first and may itself hold spaces and brackets.
      const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (Number(pgrp) === group && state !== "Z" && state !== "X") return false;
    }
    return true;
  } catch { return false; }
}
/**
 * A process can leave its group and then outlive it. On Linux every process shows the environment it was started with,
 * and the name of the run in there is used only once.
 */
function namedAfter(runId: string | undefined): number[] {
  if (process.platform !== "linux" || !runId) return [];
  const wanted = `\0${RUN_ID_VARIABLE}=${runId}\0`;
  let entries: string[];
  try { entries = readdirSync("/proc"); } catch { return []; }
  return entries.filter(entry => {
    if (!/^\d+$/.test(entry)) return false;
    // Gone again, or it belongs to somebody else.
    try { return `\0${readFileSync(`/proc/${entry}/environ`, "latin1")}`.includes(wanted); } catch { return false; }
  }).map(Number);
}
const groupExists = (pid: number) => { try { process.kill(-pid, 0); } catch { return false; } return !onlyEnded(pid); };
const signalGroup = (pid: number, signal: NodeJS.Signals) => { try { process.kill(-pid, signal); } catch { /* It has ended. */ } };
async function gone(exists: () => boolean, ms: number): Promise<boolean> {
  for (const deadline = performance.now() + ms; exists();) { if (performance.now() >= deadline) return false; await new Promise(resolve => setTimeout(resolve, POLL_MS)); }
  return true;
}

function startProblem(program: string, cause: unknown): string {
  const { code } = cause as NodeJS.ErrnoException;
  // The file itself was found before.
  if (code === "ENOEXEC") return `${program} is not a program. If it is a script, name its interpreter first, or add a first line such as #!/bin/sh`;
  if (code === "ENOENT") return `the interpreter in the first line of ${program} was not found`;
  if (code === "EACCES") return `${program} may not be executed`;
  return code ?? "the system refused it";
}

export interface CommandStart { program: string; args: readonly string[]; cwd: string; env: Record<string, string>; input: string }
/** One run of the person's command, together with everything it starts. */
export class CommandProcess {
  /** Settles when the command itself has ended. What it left behind may still be running. */
  readonly ended: Promise<void>;
  /** Settles once nothing of it is left. */
  readonly exited: Promise<Exit>;
  readonly #pid: number | undefined;
  readonly #runId: string | undefined;
  readonly #times: typeof TIMES;
  #tree: HeldTree | null = null;
  #forced = false;
  #over = false;
  #stopping: Promise<void> | null = null;
  constructor({ program, args, cwd, env, input }: CommandStart, times: typeof TIMES = TIMES) {
    this.#times = times;
    this.#runId = env[RUN_ID_VARIABLE];
    if (process.platform === "win32") prepareProcessTree();
    let child: ChildProcess | null = null, refused = "";
    // POSIX: its own process group, so that stopping it also stops what it started, and Ctrl+C reaches only this command.
    // Both streams go to standard error, because standard output belongs to the report.
    try { child = spawn(program, [...args], { cwd, env, stdio: ["pipe", 2, 2], shell: false, detached: process.platform !== "win32" }); }
    catch (cause) { refused = startProblem(program, cause); }
    this.#pid = child?.pid;
    if (process.platform === "win32" && this.#pid !== undefined) this.#tree = holdProcessTree(this.#pid);
    // An agent may answer without reading its input. That is its own business, and the captured input shows it.
    child?.stdin?.on("error", () => {});
    child?.stdin?.end(input);
    const main = new Promise<{ exitCode: number | null; signal: string | null } | { reason: string }>(resolve => {
      if (!child) { resolve({ reason: refused }); return; }
      child.once("error", cause => { if (this.#pid === undefined) resolve({ reason: startProblem(program, cause) }); });
      child.once("exit", (exitCode, signal) => resolve({ exitCode, signal }));
    });
    this.ended = main.then(() => {});
    this.exited = main.then(async (end): Promise<Exit> => {
      if ("reason" in end) return { started: false, reason: end.reason };
      const leftovers = !await gone(() => this.#exists(), this.#forced ? 0 : this.#times.leftoverMs);
      if (leftovers) await this.#end();
      this.#over = true;
      this.#tree?.close();
      return { started: true, ...end, leftovers };
    });
  }
  #exists(): boolean { return process.platform === "win32" ? this.#tree?.alive() ?? false : groupExists(this.#pid!) || namedAfter(this.#runId).length > 0; }
  #signal(signal: NodeJS.Signals): void {
    if (process.platform === "win32") { this.#tree?.terminate(); return; }
    signalGroup(this.#pid!, signal);
    for (const pid of namedAfter(this.#runId)) try { process.kill(pid, signal); } catch { /* It has ended. */ }
  }
  async #end(): Promise<void> {
    this.#signal("SIGTERM");
    if (await gone(() => this.#exists(), this.#forced ? 0 : this.#times.graceMs)) return;
    this.#signal("SIGKILL");
    await gone(() => this.#exists(), this.#times.graceMs);
  }
  /** Stops the command and everything it started. A second call does not wait for it to end by itself. */
  async stop(): Promise<void> {
    // Once everything has ended, the number may belong to somebody else's process.
    if (this.#pid === undefined || this.#over) return;
    if (this.#stopping) { this.kill(); await this.#stopping; return; }
    this.#stopping = this.#end();
    await this.#stopping;
  }
  /** At once and without waiting, for when this process itself is about to end. */
  kill(): void {
    this.#forced = true;
    if (this.#pid !== undefined && !this.#over) this.#signal("SIGKILL");
  }
}
