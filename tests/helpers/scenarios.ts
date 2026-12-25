import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compiledSources } from "./compiled-sources";
import { limit } from "./limit";
import { childWaitMs } from "./state-wait";

const root = path.resolve(import.meta.dir, "../..");
async function play(fixture: string, scenario: string) {
  const home = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-scenario-"));
  const child = Bun.spawn([process.execPath, "--no-env-file", path.join(root, `tests/fixtures/${fixture}.ts`), scenario], { cwd: root, stdout: "pipe", stderr: "pipe", timeout: childWaitMs(55_000), killSignal: "SIGKILL", env: {
    HOME: home, USERPROFILE: home, PATH: process.env.PATH!, ...compiledSources(), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), RUNPHANTOM_DB_PATH: path.join(home, "db", "fixture.db"), RUNPHANTOM_SECRET_STORE_PATH: path.join(home, "secrets.json"),
    RUNPHANTOM_CLAUDE_CLI_CHAT: "0", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", ...(process.env.RUNPHANTOM_TEST_BINARY ? { RUNPHANTOM_TEST_BINARY: process.env.RUNPHANTOM_TEST_BINARY } : {}) } });
  try {
    const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, output + errors).toBe(0);
    expect(output).toContain("passed " + scenario);
  } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}
/** Each scenario starts a daemon and has a time limit that counts from there. With twenty at once each takes about twice as long, and some reached it. */
const inTurn = limit(6);
/** Each scenario has its own process, home and daemon. Windows cannot check the owner of the policy file, so it has no local agents. */
export function playScenarios(fixture: string, scenarios: Record<string, string>, { windows = false } = {}): void {
  for (const [scenario, title] of Object.entries(scenarios)) test.concurrent.skipIf(process.platform === "win32" && !windows)(title, () => inTurn(() => play(fixture, scenario)), 600_000);
}
