import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test.skipIf(process.platform === "win32")("the real daemon guards conversations, never resends after a restart, and forgets them on a clear", async () => {
  const home = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-conversation-daemon-"));
  const child = spawn(process.execPath, ["--no-env-file", path.resolve(import.meta.dir, "fixtures/conversation-control.ts")], {
    cwd: path.resolve(import.meta.dir, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { HOME: home, PATH: process.env.PATH, RUNPHANTOM_DB_PATH: path.join(home, "db", "fixture.db"), RUNPHANTOM_SECRET_STORE_PATH: path.join(home, "secrets.json"), RUNPHANTOM_CLAUDE_CLI_CHAT: "0", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" },
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += String(chunk); });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 35_000);
  try {
    const [code] = await once(child, "close");
    expect(code, output).toBe(0); expect(output).toContain("guard, restart, clear and reuse passed");
  } finally { clearTimeout(deadline); rmSync(home, { recursive: true, force: true }); }
}, 40_000);
