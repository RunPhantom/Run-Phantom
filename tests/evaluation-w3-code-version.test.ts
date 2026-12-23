import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compareCode, parseCodeVersion, type CodeVersion } from "../src/evaluations/code-change";
import { recordCodeVersion, rewrittenFiles } from "../src/evaluations/code-version";

let root: string;
const posix = process.platform !== "win32";
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const write = (name: string, text: string | Buffer) => { mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); writeFileSync(path.join(root, name), text); };
const commit = () => { git("add", "-A"); git("commit", "-qm", "Change", "--allow-empty"); };
beforeEach(() => { root = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-code-version-")); git("init", "-q", "-b", "main"); write("agent.ts", "export {};\n"); write("prompts/system.md", "Be kind\n"); commit(); });
afterEach(() => rmSync(root, { recursive: true, force: true }));
async function record(folder = root, options = {}): Promise<CodeVersion> {
  const { version, problem } = await recordCodeVersion(folder, options);
  expect(problem).toBeNull();
  // Whatever is recorded must be storable.
  return parseCodeVersion(version);
}
const paths = (version: CodeVersion) => version.files.map(file => file.path);

describe("what is recorded", () => {
  test("a clean commit, with the fingerprints that Git itself uses", async () => {
    expect(await record()).toEqual({ commit: git("rev-parse", "HEAD").trim(), dirty: false, complete: true,
      files: ["agent.ts", "prompts/system.md"].map(file => ({ path: file, fingerprint: git("hash-object", "--no-filters", file).trim() })) });
  });
  test("an edit, a new file, a deleted file and a staged change are uncommitted changes", async () => {
    const before = await record();
    const cases: Array<[() => void, string, string]> = [
      [() => write("agent.ts", "changed\n"), "agent.ts", "changed"], [() => write("new.ts", "new\n"), "new.ts", "added"],
      [() => rmSync(path.join(root, "agent.ts")), "agent.ts", "removed"], [() => { write("agent.ts", "staged\n"); git("add", "-A"); }, "agent.ts", "changed"],
    ];
    for (const [change, file, kind] of cases) {
      change();
      const after = await record();
      expect(after.dirty).toBe(true);
      expect(compareCode(before, after).files.map(item => [item.path, item.change])).toEqual([[file, kind]]);
      git("reset", "-q", "--hard"); git("clean", "-qfd");
    }
  });
  test("an edit of the same length in the same second is seen", async () => {
    write("agent.ts", "AAAA"); commit();
    const before = await record();
    write("agent.ts", "BBBB");
    expect(compareCode(before, await record())).toMatchObject({ status: "changed" });
  });
  test("a staged change that the folder no longer has still counts as uncommitted", async () => {
    write("agent.ts", "staged\n"); git("add", "-A"); write("agent.ts", "export {};\n");
    expect((await record()).dirty).toBe(true);
  });
  test("ignored files are left out, and names never carry contents", async () => {
    write(".gitignore", ".env\n"); write(".env", "PRIVATE-MARKER"); write("agent.ts", "PRIVATE-MARKER"); commit();
    const version = await record();
    expect(paths(version)).toEqual([".gitignore", "agent.ts", "prompts/system.md"]);
    expect(JSON.stringify(version)).not.toContain("PRIVATE");
  });
  test("line ends that Git changed on checkout are not an edit", async () => {
    write("agent.ts", "one\r\ntwo\r\n");
    expect((await record()).dirty).toBe(true);
    write("agent.ts", "one\ntwo\n"); commit(); write("agent.ts", "one\r\ntwo\r\n");
    expect((await record()).dirty).toBe(false);
  });
  test("a subfolder records the whole repository, because an agent can import what lies beside it", async () => {
    write("agents/shop/main.ts", "x"); write("shared/prompt.ts", "x"); commit();
    const folder = path.join(root, "agents/shop"), before = await record(folder);
    write("shared/prompt.ts", "y");
    expect(compareCode(before, await record(folder)).files.map(file => file.path)).toEqual(["shared/prompt.ts"]);
  });
});

test("an edit that was taken back is noticed, and an untouched folder is not", async () => {
  const before = await recordCodeVersion(root);
  expect(rewrittenFiles(before, await recordCodeVersion(root))).toEqual([]);
  write("agent.ts", "tried\n"); write("agent.ts", "export {};\n");
  const after = await recordCodeVersion(root);
  expect(after.version).toEqual(before.version);
  expect(rewrittenFiles(before, after)).toEqual(["agent.ts"]);
});

describe("what could not be recorded is never called complete", () => {
  test("over the limits, the agent's own files come first", async () => {
    write("agents/shop/main.ts", "x"); write("agents/shop/untracked.ts", "x"); git("add", "agents/shop/main.ts"); git("commit", "-qm", "Agent");
    const version = await record(path.join(root, "agents/shop"), { limits: { MAX_FILES: 2 } });
    expect([paths(version), version.complete]).toEqual([["agents/shop/main.ts", "agents/shop/untracked.ts"], false]);
    write("large.bin", Buffer.alloc(2000));
    const large = await record(root, { limits: { MAX_FILE_BYTES: 1000 } });
    expect([paths(large).includes("large.bin"), large.complete]).toEqual([false, false]);
    expect((await record(root, { limits: { MAX_TOTAL_BYTES: 5 } })).complete).toBe(false);
  });
  test("an edit in a file that was left out never reads as no change", async () => {
    write("large.bin", Buffer.alloc(2000)); commit();
    const limits = { MAX_FILE_BYTES: 1000 }, before = await record(root, { limits });
    write("large.bin", Buffer.alloc(2000, 1));
    expect(compareCode(before, await record(root, { limits }))).toMatchObject({ status: "unclear", complete: false });
  });
  test("files that a sparse checkout leaves out are not deletions", async () => {
    git("update-index", "--skip-worktree", "prompts/system.md"); rmSync(path.join(root, "prompts/system.md"));
    expect(await record()).toMatchObject({ dirty: false, complete: true, files: [{ path: "agent.ts" }] });
  });
  test("a repository inside the repository", async () => {
    mkdirSync(path.join(root, "inner")); execFileSync("git", ["init", "-q"], { cwd: path.join(root, "inner") }); write("inner/x.ts", "x");
    expect(await record()).toMatchObject({ complete: false, dirty: true });
  });
  test.skipIf(!posix)("a name that cannot be stored safely", async () => {
    write("a:b.ts", "x"); write(" ", "x"); commit();
    const version = await record();
    expect([paths(version), version.complete]).toEqual([["agent.ts", "prompts/system.md"], false]);
  });
  test("no repository, no commit, no folder and no time", async () => {
    const outside = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-no-git-"));
    try {
      expect(await recordCodeVersion(outside)).toEqual({ version: null, stamps: null, problem: "The agent's folder is not in a Git repository." });
      execFileSync("git", ["init", "-q"], { cwd: outside });
      expect(await recordCodeVersion(outside)).toEqual({ version: null, stamps: null, problem: "The repository has no commit yet." });
      expect(await recordCodeVersion(path.join(outside, "missing"))).toEqual({ version: null, stamps: null, problem: "The agent's folder could not be read." });
      expect(await recordCodeVersion(root, { limits: { DEADLINE_MS: 0 } })).toEqual({ version: null, stamps: null, problem: "Reading the code took too long." });
      expect(await recordCodeVersion(root, { limits: { MAX_LIST_BYTES: 10 } })).toEqual({ version: null, stamps: null, problem: "The repository has too many files." });
    } finally { rmSync(outside, { recursive: true, force: true }); }
    const stop = new AbortController(); stop.abort(new Error("stopped"));
    let caught: unknown; await recordCodeVersion(root, { signal: stop.signal }).catch((error: unknown) => { caught = error; });
    expect((caught as Error).message).toBe("stopped");
  });
});

describe.skipIf(!posix)("a repository cannot use the recorder", () => {
  test("nothing that it configures is run, and nothing in it is written", async () => {
    const ran = path.join(root, "..", `${path.basename(root)}-ran`), program = path.join(root, "evil.sh");
    write("evil.sh", `#!/bin/sh\ntouch '${ran}'\ncat\n`); chmodSync(program, 0o755);
    write(".gitattributes", "* filter=evil diff=evil\n"); commit();
    for (const [key, value] of [["core.fsmonitor", program], ["core.hooksPath", root], ["filter.evil.clean", program], ["filter.evil.process", program], ["diff.evil.textconv", program], ["diff.external", program], ["core.pager", program], ["core.sshCommand", program], ["core.editor", program]]) git("config", key, value);
    write("post-index-change", `#!/bin/sh\ntouch '${ran}'\n`); chmodSync(path.join(root, "post-index-change"), 0o755);
    write("agent.ts", "edited\n");
    const index = git("rev-parse", "--git-path", "index").trim(), before = Bun.hash(await Bun.file(path.join(root, index)).arrayBuffer());
    rmSync(ran, { force: true });
    expect((await record()).dirty).toBe(true);
    expect(existsSync(ran)).toBe(false);
    expect(Bun.hash(await Bun.file(path.join(root, index)).arrayBuffer())).toBe(before);
  });
  test("a link is recorded as a link, and a folder that became one is not followed", async () => {
    const outside = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-outside-"));
    try {
      writeFileSync(path.join(outside, "system.md"), "PRIVATE"); symlinkSync(path.join(outside, "system.md"), path.join(root, "link.md")); commit();
      const before = await record();
      expect(before).toMatchObject({ dirty: false, complete: true });
      writeFileSync(path.join(outside, "system.md"), "PRIVATE, edited");
      expect(await record()).toEqual(before);
      renameSync(path.join(root, "prompts"), path.join(outside, "prompts")); symlinkSync(outside, path.join(root, "prompts"));
      const after = await record();
      expect(paths(after)).not.toContain("prompts/system.md");
      expect(after.complete).toBe(false);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });
  test("a pipe in place of a file does not block", async () => {
    rmSync(path.join(root, "agent.ts")); execFileSync("mkfifo", [path.join(root, "agent.ts")]);
    expect((await record(root, { limits: { DEADLINE_MS: 5000 } })).complete).toBe(false);
  });
});
