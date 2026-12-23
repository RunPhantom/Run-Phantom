/**
 * Records which code a run used: the commit, whether anything was uncommitted, and one fingerprint per file. It returns names and
 * fingerprints, never contents, so nothing that it returns can hold a line of the user's code.
 *
 * For the command that runs the user's own agent, call it from the terminal like this, before the first case and after each one:
 *
 *   const { version, problem } = await recordCodeVersion(process.cwd());
 *
 * `version` is null when it could not be recorded, and `problem` then says why in words for a person. It never throws, except when
 * `signal` is aborted. Give the version to `saveRunCode(database, runId, version)` in code-version-store.ts once the run is known.
 *
 * It covers the whole repository and not only `directory`, because an agent in a subfolder may import code from beside it. When the
 * repository has more files than fit, those in `directory` come first and the version says that it is not complete.
 *
 * Git is asked only for names, IDs and the state of its index. None of these commands runs a hook, a filter, a pager or another
 * program that the repository configures, and none writes to the repository. The contents are read here and hashed as Git would hash
 * them without a filter. A file that Git LFS manages therefore counts as uncommitted, but its fingerprint is still right. A change
 * of the file mode alone, such as "chmod +x", is not seen.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gitReadEnvironment } from "../verification/change-context";
import { CODE_VERSION_LIMITS, isSafePath, type CodeFile, type CodeVersion } from "./code-change";

export const RECORD_LIMITS = { DEADLINE_MS: 15_000, MAX_LIST_BYTES: 16 * 1024 * 1024, MAX_FILE_BYTES: 32 * 1024 * 1024, MAX_TOTAL_BYTES: 512 * 1024 * 1024, PARALLEL: 16 } as const;
/**
 * `stamps` tells when each file was last written, so that an edit that was taken back while a run was going is still noticed.
 * It is for comparing two records of one process and is never stored.
 */
export type RecordedCode = { version: CodeVersion; stamps: ReadonlyMap<string, string>; problem: null } | { version: null; stamps: null; problem: string };
export interface RecordOptions {
  signal?: AbortSignal;
  /** Tests only. */
  limits?: Partial<Record<keyof typeof RECORD_LIMITS | "MAX_FILES", number>>;
}

class Unavailable extends Error {}
const TOO_SLOW = "Reading the code took too long.";

/** Files written between two records whose contents are the same again. */
export function rewrittenFiles(before: RecordedCode, after: RecordedCode): string[] {
  if (!before.stamps || !after.stamps) return [];
  const { stamps } = after;
  return [...before.stamps].flatMap(([name, stamp]) => stamps.has(name) && stamps.get(name) !== stamp ? [name] : []).sort();
}

/** The global settings stay, because a person may ignore files or trust a folder there. System settings and repository programs do not. */
function environment(): Record<string, string> {
  const { GIT_CONFIG_GLOBAL: _none, ...env } = gitReadEnvironment(process.env, process.platform);
  for (const name of ["HOME", "XDG_CONFIG_HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"]) { const value = process.env[name]; if (value) env[name] = value; }
  env.HOME ??= os.homedir();
  return env;
}

function git(cwd: string, args: string[], signal: AbortSignal, maxBytes: number): Promise<{ code: number | null; out: Buffer; error: string }> {
  const env = environment(), nothing = process.platform === "win32" ? "NUL" : "/dev/null";
  const executable = process.platform === "win32" ? Bun.which("git", { PATH: env.PATH }) : "git";
  if (!executable) return Promise.reject(new Unavailable("Git is not installed."));
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", `core.hooksPath=${nothing}`, "-c", "protocol.allow=never", ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const chunks: Buffer[] = [];
    let bytes = 0, error = "", failure: Error | undefined;
    const stop = (reason: Error) => { failure ??= reason; child.kill("SIGKILL"); };
    const aborted = () => stop(new Unavailable(TOO_SLOW));
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
    child.stdout.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > maxBytes) stop(new Unavailable("The repository has too many files.")); else chunks.push(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { if (error.length < 4096) error += chunk.toString("utf8"); });
    child.on("error", () => { failure ??= new Unavailable("Git is not installed."); });
    child.on("close", code => { signal.removeEventListener("abort", aborted); if (failure) reject(failure); else resolve({ code, out: Buffer.concat(chunks), error }); });
  });
}

/** Git may list a name that is not text. Such a name cannot be stored, so it is null and the version is not complete. */
function names(list: Buffer): Array<string | null> {
  const decoder = new TextDecoder("utf-8", { fatal: true }), out: Array<string | null> = [];
  for (let start = 0, end = list.indexOf(0); end !== -1; start = end + 1, end = list.indexOf(0, start)) {
    try { out.push(decoder.decode(list.subarray(start, end))); } catch { out.push(null); }
  }
  return out;
}

export async function recordCodeVersion(directory: string, { signal: caller, limits: changed }: RecordOptions = {}): Promise<RecordedCode> {
  const limits = { ...RECORD_LIMITS, MAX_FILES: CODE_VERSION_LIMITS.MAX_FILES as number, ...changed };
  const deadline = AbortSignal.timeout(limits.DEADLINE_MS), signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
  try { return { ...await record(directory, signal, limits), problem: null }; }
  catch (error) {
    caller?.throwIfAborted();
    return { version: null, stamps: null, problem: deadline.aborted ? TOO_SLOW : error instanceof Unavailable ? error.message : "The agent's folder could not be read." };
  }
}

async function record(directory: string, signal: AbortSignal, limits: Record<keyof typeof RECORD_LIMITS | "MAX_FILES", number>): Promise<{ version: CodeVersion; stamps: ReadonlyMap<string, string> }> {
  const folder = await realpath(directory);
  const run = async (cwd: string, ...args: string[]) => {
    const result = await git(cwd, args, signal, limits.MAX_LIST_BYTES);
    if (result.code !== 0) throw new Unavailable("Git could not read this folder.");
    return result.out;
  };
  const top = await git(folder, ["rev-parse", "--show-toplevel"], signal, 65_536);
  if (top.code !== 0) throw new Unavailable(/dubious ownership/.test(top.error) ? "Git does not trust this folder, because another user owns it." : "The agent's folder is not in a Git repository.");
  const root = await realpath(top.out.toString("utf8").replace(/\r?\n$/, ""));
  const head = await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], signal, 65_536), commit = head.out.toString("utf8").trim();
  if (head.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw new Unavailable("The repository has no commit yet.");
  // Names and IDs from the index, names that Git would add, and what is staged. No command here opens a file of the working folder.
  const [index, untracked, staged] = await Promise.all([run(root, "ls-files", "-z", "-t", "--stage"), run(root, "ls-files", "-z", "--others", "--exclude-standard"),
    run(root, "diff-index", "--cached", "--raw", "-z", "--no-renames", "--ignore-submodules=none", commit)]);

  let complete = true, dirty = staged.length > 0;
  const tracked = new Map<string, string | null>(), found: string[] = [], sparse = new Set<string>(), stamps = new Map<string, string>();
  const add = (name: string | null, id: string | null) => {
    if (name === null || !isSafePath(name)) { complete = false; dirty ||= id === null; return; }
    // A conflict lists one name up to three times.
    if (tracked.has(name)) { tracked.set(name, null); return; }
    tracked.set(name, id); found.push(name);
  };
  for (const row of names(index)) {
    const match = row === null ? null : /^([A-Z?]) (\d{6}) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(row);
    // 160000 is another repository inside this one. Its files are not listed, so a change there would be missed.
    if (!match || match[2] === "160000") { complete = false; continue; }
    // A sparse checkout leaves these files out on purpose, so their absence is not a deletion.
    if (match[1] === "S") sparse.add(match[5]);
    add(match[5], match[4] === "0" ? match[3] : null);
  }
  for (const name of names(untracked)) {
    dirty = true;
    if (name?.endsWith("/")) complete = false; else add(name, null);
  }

  const inside = path.relative(root, folder).split(path.sep).join("/"), own = inside ? `${inside}/` : "";
  const rank = (name: string) => (name.startsWith(own) ? 0 : 2) + (tracked.get(name) === null ? 1 : 0);
  if (found.length > limits.MAX_FILES) { complete = false; found.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1)); found.length = limits.MAX_FILES; }

  const algorithm = commit.length === 64 ? "sha256" : "sha1", files: CodeFile[] = [], folders = new Map<string, Promise<boolean>>();
  const hash = (content: Buffer | string) => createHash(algorithm).update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest("hex");
  /** A folder that was replaced by a link would lead outside the repository. */
  const isInside = (name: string) => {
    const parent = path.dirname(path.join(root, name));
    let known = folders.get(parent);
    if (!known) { known = realpath(parent).then(real => real === parent, () => false); folders.set(parent, known); }
    return known;
  };
  let budget = limits.MAX_TOTAL_BYTES, next = 0;
  /** False when the file is gone, and null when it could not be read. */
  const readOne = async (name: string): Promise<string | false | null> => {
    const file = path.join(root, name);
    let stat;
    try { stat = await lstat(file, { bigint: true }); } catch (error) { return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "") ? false : null; }
    if (!await isInside(name)) return null;
    stamps.set(name, `${stat.ino}:${stat.ctimeNs}`);
    const id = tracked.get(name) ?? null;
    if (stat.isSymbolicLink()) { const own = hash(await readlink(file)); if (id !== own) dirty = true; return own; }
    if (!stat.isFile() || Number(stat.size) > limits.MAX_FILE_BYTES || (budget -= Number(stat.size)) < 0) return null;
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size > limits.MAX_FILE_BYTES) return null;
      const content = await handle.readFile(), own = hash(content);
      if (id !== own) {
        // Git stores LF for a file that it checks out with CRLF, so only the line ends differ from the commit.
        const unix = content.includes("\r\n") && !content.includes(0) ? hash(Buffer.from(content.toString("latin1").replaceAll("\r\n", "\n"), "latin1")) : own;
        if (id !== unix) dirty = true;
      }
      return own;
    } finally { await handle.close(); }
  };
  await Promise.all(Array.from({ length: limits.PARALLEL }, async () => {
    while (next < found.length) {
      signal.throwIfAborted();
      const name = found[next++], result = await readOne(name).catch(() => null);
      if (result === null) complete = false;
      else if (result === false) dirty ||= !sparse.has(name);
      else files.push({ path: name, fingerprint: result });
    }
  }));
  signal.throwIfAborted();
  files.sort((a, b) => a.path < b.path ? -1 : 1);
  return { version: { commit, dirty, complete, files }, stamps };
}
