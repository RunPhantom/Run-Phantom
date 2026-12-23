import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const scenarios = {
  fixed: "a changed prompt is what gets tested, consent comes first and the input becomes a case",
  failing: "failures are counted, compared with the original and traced to changed files",
  late: "steps that arrive late change the answer, also after it was given",
  errors: "an agent that fails is still judged by its trace, and one without a trace proves nothing",
  broken: "an agent that broke off or never answered cannot pass a check for something that must not happen",
  unfinished: "a repeat whose model call failed or whose reply was cut off is never a fix",
  hidden: "a repeat that ended in an error or without a reply is never a fix",
  deleted: "what a deleted run held leaves the check, also while it is running",
  claims: "an older run, or a second trace for the same run, is never taken for a new one",
  judged: "a model judge is asked no more often than was agreed",
  cases: "an answer about one case of a run is no answer about another",
  silent: "a judge that cannot answer is named as the reason, and the agent stops",
  limits: "a judge with requirements needs a limit, stays inside it and tells one failure from another",
  moving: "code that changes during the repeats gives no answer",
  stopping: "stopping, clearing and restarting never pass and never send anything again",
  refusals: "what cannot be checked is refused before the agent runs",
  prove: "the brief, its MCP tool and the command agree, and only graded runs exit with 0",
};
for (const [scenario, title] of Object.entries(scenarios)) test.concurrent.skipIf(process.platform === "win32")(title, async () => {
  const home = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-fix-loop-"));
  const child = spawn(process.execPath, ["--no-env-file", path.resolve(import.meta.dir, "fixtures/fix-loop-control.ts"), scenario], {
    cwd: path.resolve(import.meta.dir, ".."), env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, RUNPHANTOM_DB_PATH: path.join(home, "db", "fixture.db"),
      RUNPHANTOM_SECRET_STORE_PATH: path.join(home, "secrets.json"), RUNPHANTOM_CLAUDE_CLI_CHAT: "0", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { output += String(chunk); });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 115_000);
  try {
    const [code] = await once(child, "close");
    expect(code, output).toBe(0);
    expect(output).toContain(`passed ${scenario}`);
  } finally { clearTimeout(deadline); rmSync(home, { recursive: true, force: true }); }
}, 120_000);
