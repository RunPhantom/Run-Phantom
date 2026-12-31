import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { manageCodexHooks } from "../src/coding-hooks/codex-install";
import { PROGRAM } from "../src/source-paths";

const entry = path.resolve(import.meta.dir, "../src/index.ts");
let home: string;
beforeEach(() => { home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runphantom hook messages "))); });
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

async function hooks(...args: string[]) {
  const child = Bun.spawn([process.execPath, "--no-env-file", entry, "hooks", ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: "", RUNPHANTOM_PORT: "9", RUNPHANTOM_SKIP_START: "1", RUNPHANTOM_DB_PATH: path.join(home, "hooks.db") },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [error, status] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  return { error, status };
}

test("installing for the guide's placeholder path says the folder is missing", async () => {
  const missing = path.join(home, "your", "project");
  const result = await hooks("install", "claude", "--global", "--cwd", missing);
  expect(result.status).toBe(64);
  expect(result.error).toContain(`Project folder not found: ${missing}`);
  expect(result.error).toContain("Nothing was changed.");
});

test("a file is not accepted as a project folder", async () => {
  const file = path.join(home, "notes.txt"); fs.writeFileSync(file, "");
  expect((await hooks("install", "claude", "--global", "--cwd", file)).error).toContain(`Not a folder: ${file}`);
});

test.skipIf(process.platform === "win32")("a symlinked project names the real path to use", async () => {
  const real = path.join(home, "real"), link = path.join(home, "link");
  fs.mkdirSync(real); fs.symlinkSync(real, link);
  expect((await hooks("install", "cursor", "--local", "--cwd", link)).error).toContain(`Use the real path instead: --cwd ${real}`);
});

test("full capture without its consent flags names all three", async () => {
  const result = await hooks("install", "claude", "--local", "--cwd", home, "--full");
  expect(result.status).toBe(64);
  expect(result.error).toContain("--local --full --consent-full");
});

test("an unknown argument is named and followed by the usage", async () => {
  const result = await hooks("install", "claude", "--everywhere");
  expect(result.error).toContain("unknown hooks argument: --everywhere");
  expect(result.error).toContain("usage: runphantom hooks");
});

test("doctor before any install says the hooks are not installed", async () => {
  const result = await hooks("doctor", "claude", "--global", "--cwd", home);
  expect(result.status).toBe(64);
  expect(result.error).toContain("No claude hooks are installed for this project.");
  expect(result.error).not.toContain("ENOENT");
  expect(result.error).toContain(process.platform === "win32" ? "not available on Windows" : `${PROGRAM} hooks install claude --global --cwd '${home}'`);
});

test("doctor keeps the original error when the database cannot be opened", async () => {
  fs.writeFileSync(path.join(home, "hooks.db"), "not a database".repeat(100));
  const result = await hooks("doctor", "claude", "--global", "--cwd", home);
  expect(result.status).toBe(64);
  expect(result.error).not.toContain("hooks are installed for this project");
  expect(result.error).not.toMatch(/^\s+at /m);
});

test("doctor names a mistyped project folder", async () => {
  const missing = path.join(home, "typo");
  expect((await hooks("doctor", "claude", "--local", "--cwd", missing)).error).toContain(`Project folder not found: ${missing}`);
});

test.skipIf(process.platform === "win32")("installing for Codex before Codex has run says what is missing", async () => {
  const result = await hooks("install", "codex", "--local", "--cwd", home, "--full", "--consent-full");
  expect(result.error).toContain("Codex folder not found");
  expect(result.error).toContain("Start Codex once");
});

test.skipIf(process.platform === "win32")("Codex doctor before any install reports missing and creates nothing", async () => {
  expect(await manageCodexHooks("doctor", { workspace: home, home })).toEqual({ configuration: "missing", captureVerified: false });
  expect(fs.existsSync(path.join(home, ".runphantom"))).toBe(false);
});
