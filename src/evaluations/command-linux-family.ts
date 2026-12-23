import { readdirSync, readFileSync } from "node:fs";
import { RUN_ID_VARIABLE } from "./command-environment";

const PR_SET_CHILD_SUBREAPER = 36, WNOHANG = 1;
interface Seen { parent: number; group: number; ended: boolean }
interface Libc { prctl(option: number, value: number, a: number, b: number, c: number): number; waitpid(pid: number, status: null, options: number): number }

let libc: Libc | null | undefined;
function openLibc(): Libc | null {
  if (libc !== undefined) return libc;
  // Loaded here because the module does not exist outside Bun, and other systems never need it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { dlopen, FFIType: { i32, u64, ptr } } = require("bun:ffi") as typeof import("bun:ffi");
  const musl = process.arch === "arm64" ? "libc.musl-aarch64.so.1" : "libc.musl-x86_64.so.1";
  for (const name of ["libc.so.6", musl]) {
    try { libc = dlopen(name, { prctl: { args: [i32, u64, u64, u64, u64], returns: i32 }, waitpid: { args: [i32, ptr, i32], returns: i32 } }).symbols as unknown as Libc; return libc; } catch { /* The other kind of system. */ }
  }
  return libc = null;
}

function everyProcess(): Map<number, Seen> {
  const all = new Map<number, Seen>();
  let entries: string[];
  try { entries = readdirSync("/proc"); } catch { return all; }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let stat: string;
    try { stat = readFileSync(`/proc/${entry}/stat`, "utf8"); } catch { continue; }
    // The name comes first and may itself hold spaces and brackets.
    const [state, parent, group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    all.set(Number(entry), { parent: Number(parent), group: Number(group), ended: state === "Z" || state === "X" });
  }
  return all;
}

/**
 * Everything that one command started. A process can leave its group, its session and its parent, and can hide its
 * environment. Linux then hands it to the nearest ancestor that asked for such orphans, so this process asks.
 */
export class LinuxFamily {
  /** What this process had started before belongs to somebody else. */
  readonly #others = new Set([...everyProcess()].filter(([, { parent }]) => parent === process.pid).map(([pid]) => pid));
  readonly #asked = openLibc()?.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) === 0;
  #pid: number | undefined;
  constructor(private readonly runId: string | undefined) {}
  hold(pid: number | undefined): void { this.#pid = pid; }

  /** The processes that are still running. An ended one that nobody has collected yet does not count. */
  members(): number[] {
    const all = everyProcess(), known = new Map<number, boolean>([[process.pid, true], ...[...this.#others].map((pid): [number, boolean] => [pid, false])]);
    const descends = (pid: number): boolean => {
      const answer = known.get(pid);
      if (answer !== undefined) return answer;
      known.set(pid, false);
      const parent = all.get(pid)?.parent, found = !!parent && descends(parent);
      known.set(pid, found);
      return found;
    };
    return [...all].filter(([pid, item]) => pid !== process.pid && !item.ended && !this.#others.has(pid) && (item.group === this.#pid || descends(pid) || this.#named(pid))).map(([pid]) => pid);
  }
  /** Also finds one that was started before this process could ask for orphans, or where it may not ask. */
  #named(pid: number): boolean {
    if (!this.runId) return false;
    // Gone again, or it belongs to somebody else.
    try { return `\0${readFileSync(`/proc/${pid}/environ`, "latin1")}`.includes(`\0${RUN_ID_VARIABLE}=${this.runId}\0`); } catch { return false; }
  }

  /** Collects the orphans that have ended, because nobody else will, and takes no more of them. */
  release(): void {
    if (!this.#asked) return;
    for (const [pid, { parent, ended }] of everyProcess()) if (ended && parent === process.pid && pid !== this.#pid && !this.#others.has(pid)) openLibc()?.waitpid(pid, null, WNOHANG);
    openLibc()?.prctl(PR_SET_CHILD_SUBREAPER, 0, 0, 0, 0);
  }
}
