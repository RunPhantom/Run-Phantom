import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const scenarios = {
  retention: "a nearly full profile refuses a run before dispatch instead of losing its grades",
  capacity: "removing executions frees their capacity without reviving an operation key",
  policy: "attempts withheld by a local policy change are recorded as never sent",
  replay: "a replay agent that echoes only replayRunId receives a grade",
  recovery: "one unreadable execution does not stop the daemon from starting",
  rename: "a free endpoint keeps working after its cost account is renamed",
};
for (const [scenario, title] of Object.entries(scenarios)) test.skipIf(process.platform === "win32")(title, async () => {
  const home = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-execution-scenario-"));
  const child = spawn(process.execPath, ["--no-env-file", path.resolve(import.meta.dir, "fixtures/execution-daemon-control.ts"), scenario], {
    cwd: path.resolve(import.meta.dir, ".."), env: {
      HOME: home, USERPROFILE: home, PATH: process.env.PATH, RUNPHANTOM_DB_PATH: path.join(home, "db", "fixture.db"),
      RUNPHANTOM_SECRET_STORE_PATH: path.join(home, "secrets.json"), RUNPHANTOM_CLAUDE_CLI_CHAT: "0", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "",
    }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { output += String(chunk); });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 55_000);
  try {
    const [code] = await once(child, "close");
    expect(code, output).toBe(0);
    expect(output).toContain("passed " + scenario);
  } finally {
    clearTimeout(deadline);
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
