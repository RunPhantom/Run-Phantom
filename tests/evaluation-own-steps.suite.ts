import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { childWaitMs } from "./helpers/state-wait";

for (const [scene, name] of [
  ["healthy", "cases pass on their own steps, also beside event IDs of the agent's own"], ["replay", "a step that names another case by its replay ID counts for neither"],
  ["event", "a step that names another case by its event ID counts for neither"], ["unknown", "a step that names an unknown call is not counted"],
  ["second", "a second trace is noticed when only a later step names the call"], ["copies", "the last copy of a step in one batch counts"],
] as const) test.skipIf(process.platform === "win32")(name, async () => {
  const home = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-own-steps-"));
  const child = spawn(process.execPath, ["--no-env-file", path.resolve(import.meta.dir, "fixtures/own-steps-control.ts"), scene], {
    cwd: path.resolve(import.meta.dir, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { HOME: home, PATH: process.env.PATH, RUNPHANTOM_DB_PATH: path.join(home, "db", "fixture.db"), RUNPHANTOM_SECRET_STORE_PATH: path.join(home, "secrets.json"), RUNPHANTOM_CLAUDE_CLI_CHAT: "0", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" },
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += String(chunk); });
  const deadline = setTimeout(() => child.kill("SIGKILL"), childWaitMs(30_000));
  try { const [code] = await once(child, "close"); expect(code, output).toBe(0); expect(output).toContain("own steps checked"); }
  finally { clearTimeout(deadline); rmSync(home, { recursive: true, force: true }); }
}, childWaitMs(35_000));
