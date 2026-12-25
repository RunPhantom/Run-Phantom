import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compiledSources } from "./helpers/compiled-sources";
import { limit } from "./helpers/limit";

// Most of the time is spent waiting for late steps, so the scenarios run side by side, six at once as in `playScenarios`. The first four are short and make room for the rest.
const scenarios = {
  refusals: "what cannot be checked is refused before the agent runs",
  traced: "a comparison and the brief name the files that changed between two repeats",
  stopping: "stopping, clearing and restarting never pass and never send anything again",
  prove: "the brief, its MCP tool and the command agree, and only graded runs exit with 0",
  untraced: "an agent that fails without a trace proves nothing, and is not asked again",
  done: "an agent that says it is done without a trace proves nothing",
  fixed: "a changed prompt is what gets tested, consent comes first and the input becomes a case",
  failing: "failures are counted, compared with the original and traced to changed files",
  late: "steps that arrive late change the answer",
  foreign: "a step of another run proves no fix, and the event ID of the first run may be repeated",
  open: "an open step is waited for, and steps that arrive after the answer take it back",
  claims: "an older run, or a second trace for the same run, is never taken for a new one",
  broken: "an agent that broke off or never answered cannot pass a check for something that must not happen",
  unfinished: "a repeat whose model call failed or whose reply was cut off is never a fix",
  hidden: "a repeat that ended in an error or without a reply is never a fix",
  cases: "an answer about one case of a run is no answer about another",
  stale: "an agent that Run Phantom started is started again with the code on disk, and one that somebody else runs proves nothing",
  moving: "code that changes during the repeats gives no answer",
  undone: "an edit that was taken back is noticed, and code outside of Git is not compared",
  errors: "an agent that fails is still judged by its trace",
  limits: "a judge with requirements needs a limit and stays inside it",
  deleted: "what a deleted run held leaves the check, also while it is running",
  silent: "a judge that cannot answer is named as the reason, and the agent stops",
  different: "another failure is named as such, and another input is not this input",
  judged: "a model judge is asked no more often than was agreed",
  requirements: "a judge with requirements tells one failure from another",
  expected: "a judge reads the expected answer of the case",
  proven: "a repeat that ended in an error can still prove a failure",
};
const inTurn = limit(6);
for (const [scenario, title] of Object.entries(scenarios)) test.concurrent.skipIf(process.platform === "win32")(title, () => inTurn(async () => {
  const home = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-fix-loop-"));
  const child = spawn(process.execPath, ["--no-env-file", path.resolve(import.meta.dir, "fixtures/fix-loop-control.ts"), scenario], {
    cwd: path.resolve(import.meta.dir, ".."), env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, ...compiledSources(), RUNPHANTOM_DB_PATH: path.join(home, "db", "fixture.db"),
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
}), 600_000);
