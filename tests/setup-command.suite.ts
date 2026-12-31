import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { childWaitMs } from "./helpers/state-wait";

const entry = path.resolve(import.meta.dir, "../src/index.ts"), WAIT = childWaitMs(60_000);
let home: string;
beforeEach(() => { home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runphantom-setup-"))); });
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

async function setup(...args: string[]) {
  const child = Bun.spawn([process.execPath, "--no-env-file", entry, "setup", ...args], {
    cwd: home, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: "", CODEX_HOME: "", CLAUDE_CONFIG_DIR: "", RUNPHANTOM_PORT: "9", RUNPHANTOM_SKIP_START: "1", RUNPHANTOM_DB_PATH: path.join(home, "runs.db") },
  });
  const [status, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { status, out, error };
}
const has = (...parts: string[]) => fs.existsSync(path.join(home, ...parts));

test("setup changes only the coding agents that are on this computer, and names each file", async () => {
  fs.mkdirSync(path.join(home, ".codex"));
  const { status, out, error } = await setup("--global");
  expect([status, error]).toEqual([0, ""]);
  expect(out).toContain(`Codex: `);
  expect(out).toContain(path.join(home, ".codex", "config.toml"));
  expect(has(".codex", "config.toml")).toBe(true);
  if (process.platform !== "win32") expect(fs.statSync(path.join(home, ".runphantom")).mode & 0o777).toBe(0o700);
  for (const folder of [".claude", ".claude.json", ".cursor", ".codeium", ".config/opencode", ".config/amp", "Library/LaunchAgents", ".config/autostart"]) expect([folder, has(folder)]).toEqual([folder, false]);
}, WAIT);

test("without a coding agent, setup says so and writes nothing", async () => {
  const { status, error } = await setup("--global");
  expect(status).toBe(64);
  expect(error).toContain("none of the supported coding agents was found on this computer");
  expect(error).not.toContain("Amp");
  expect(fs.readdirSync(home).filter(name => name !== "Library" && name !== ".bun")).toEqual([]);
}, WAIT);
