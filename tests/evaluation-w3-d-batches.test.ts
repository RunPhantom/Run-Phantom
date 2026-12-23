import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
async function play(scenario: string, limitMs: number) {
  const home = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-batch-"));
  const child = Bun.spawn([process.execPath, "--no-env-file", path.join(root, "tests/fixtures/batch-control.ts"), scenario], { cwd: root, stdout: "pipe", stderr: "pipe", timeout: limitMs, killSignal: "SIGKILL", env: {
    HOME: home, USERPROFILE: home, PATH: process.env.PATH!, RUNPHANTOM_DB_PATH: path.join(home, "db", "fixture.db"), RUNPHANTOM_SECRET_STORE_PATH: path.join(home, "secrets.json"),
    RUNPHANTOM_CLAUDE_CLI_CHAT: "0", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" } });
  try {
    const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, output + errors).toBe(0);
    expect(output).toContain("passed " + scenario);
  } finally { rmSync(home, { recursive: true, force: true }); }
}

const scenarios = {
  late: "a second refund that arrives a second after the reply is graded with the first",
  exporter: "an exporter that sends in batches is given time to finish an incomplete trace",
  grown: "a trace that grows after it was graded is marked, counts as unknown and cannot be saved as an experiment",
  claims: "a call that two runs ever claimed stays unknown, also when one of them disappears",
  rerun: "a rerun runs exactly the cases that did not pass, and never decides the release gate",
  mustPass: "four of five passes, except for a must-pass case, and every pass decides together",
  restart: "a closed or crashed daemon ends a batch without sending anything again",
  stop: "one batch runs at a time and a stop, a delete or a clear leaves nothing half done",
  limits: "one slow call loses only its own case, and every refusal comes before the agent acts",
  full: "a profile at every limit still runs 50 cases five times",
};
// The policy file needs POSIX owners and modes, so Windows cannot run a local agent.
for (const [scenario, title] of Object.entries(scenarios)) test.concurrent.skipIf(process.platform === "win32")(title, () => play(scenario, 55_000), 60_000);
