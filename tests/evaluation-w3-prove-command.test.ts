import { expect, test } from "bun:test";
import { agreeToJudges, runProve, type ProveIo } from "../src/evaluations/cli-prove";
import { startCommand } from "../src/source-paths";
import type { FixCheckPlan, FixCheckView } from "../src/evaluations/fix-loop-protocol";

const plan = (changes: Partial<FixCheckPlan> = {}): FixCheckPlan => ({ runId: "run", runName: "Run", agent: "shop", agentReady: true, checks: [], judge: { perRun: 0, original: 0 }, problem: null, terminal: null, terminalProblem: null, busy: null, ...changes });
const view = (changes: Partial<FixCheckView> = {}, counts: Partial<FixCheckView["result"]["counts"]> = {}, verdict: FixCheckView["result"]["verdict"] = "fixed"): FixCheckView => ({
  id: "check", status: "completed", createdAt: 1, completedAt: 2, runId: "run", runName: "Run", agent: "shop", source: { kind: "experiment", experimentId: "e", caseId: "c" }, planned: 2, checks: [], progress: null, repeats: [],
  result: { verdict, headline: "Headline", counts: { planned: 2, pass: 2, fail: 0, unknown: 0, sameFailure: 0, differentFailure: 0, unclearFailure: 0, ...counts }, before: null, notes: [] },
  code: null, codeProblem: null, changedDuring: [], judgeSpend: null, problem: null, savedCase: null, ...changes });
const ARGS = ["--experiment", "e", "--case", "c", "--runs", "2"], AGREE = [...ARGS, "--allow-side-effects"];

async function prove(args: string[], { answers = [plan(), view()], ask = null, status = 200 }: { answers?: unknown[]; ask?: ProveIo["ask"]; status?: number } = {}) {
  const sent: Array<{ url: string; body: unknown }> = [], lines: string[] = [];
  const code = await runProve(args, { out: line => lines.push(line), err: line => lines.push(line), ask, pollMs: 1,
    fetch: ((url: string, init?: RequestInit) => { sent.push({ url, body: init?.body ? JSON.parse(init.body as string) : null }); return Promise.resolve(Response.json(answers[Math.min(sent.length, answers.length) - 1], { status })); }) as unknown as typeof fetch }, "http://127.0.0.1:5947");
  return { code, sent, text: lines.join("\n") };
}
const started = (sent: Array<{ url: string }>) => sent.filter(item => item.url.endsWith("/fix-checks")).length;

test("exits with 0 only when every planned run passed", async () => {
  expect((await prove(AGREE)).code).toBe(0);
  const wrong: Array<[FixCheckView, 1 | 2]> = [
    [view({}, { pass: 1, fail: 1 }, "stillFailing"), 1], [view({}, { pass: 0, fail: 2 }, "failsDifferently"), 1], [view({}, { pass: 1, unknown: 1 }, "couldNotCheck"), 2],
    // A verdict that its own numbers do not support is not a pass.
    [view({}, { pass: 1 }), 2], [view({}, { fail: 1 }), 2], [view({}, { unknown: 1 }), 2], [view({}, { planned: 1, pass: 1 }), 2],
    [view({ status: "cancelled" }), 2], [view({ status: "interrupted" }), 2],
  ];
  for (const [answer, code] of wrong) expect((await prove(AGREE, { answers: [plan(), answer] })).code).toBe(code);
  expect((await prove(AGREE, { answers: [plan(), { error: "Broken" }], status: 500 })).code).toBe(2);
  expect((await prove(AGREE, { answers: [plan(), {}] })).code).toBe(2);
});

test("nothing starts without a clear yes", async () => {
  const silent = await prove(ARGS);
  expect([silent.code, started(silent.sent)]).toEqual([2, 0]);
  expect(silent.text).toContain("This runs shop 2 times. It may call paid models and change real data.");
  for (const answer of ["", "n", "sure", "yes please"]) { const result = await prove(ARGS, { ask: () => Promise.resolve(answer) }); expect([result.code, started(result.sent)]).toEqual([2, 0]); }
  for (const answer of ["y", "YES "]) expect((await prove(ARGS, { ask: () => Promise.resolve(answer) })).code).toBe(0);
  expect((await prove(AGREE, { answers: [plan({ problem: "The original run was deleted." })] })).text).toContain("The original run was deleted.");
});

test("an interrupt before the start starts nothing", async () => {
  const stop = new AbortController(), sent: string[] = [], lines: string[] = [];
  const code = await runProve(AGREE, { out: line => lines.push(line), err: line => lines.push(line), ask: null, signal: stop.signal,
    fetch: ((url: string) => { sent.push(url); stop.abort(); return Promise.resolve(Response.json(plan())); }) as unknown as typeof fetch }, "http://127.0.0.1:5947");
  expect([code, sent.length, lines.at(-1)]).toEqual([2, 1, "Nothing was run."]);
});

test("without an answer it names the start command with the port that was asked", async () => {
  const lines: string[] = [], url = "http://127.0.0.1:6503";
  const code = await runProve(AGREE, { out: line => lines.push(line), err: line => lines.push(line), ask: null, fetch: (() => Promise.reject(new Error("refused"))) as unknown as typeof fetch }, url);
  expect([code, startCommand(url).includes("RUNPHANTOM_PORT=6503")]).toEqual([2, true]);
  expect(lines.join("\n")).toContain(`Start it with: ${startCommand(url)}`);
});

test("a model judge needs its own permission", async () => {
  const judged = plan({ judge: { perRun: 2, original: 1 } }), refused = await prove(AGREE, { answers: [judged] });
  expect([refused.code, started(refused.sent)]).toEqual([2, 0]);
  expect(refused.text).toContain("up to 5 calls to a model judge");
  const allowed = await prove([...AGREE, "--allow-judges"], { answers: [judged, view()] });
  expect(allowed.code).toBe(0);
  expect(allowed.sent[1].body).toMatchObject({ allowModelJudges: true, allowSideEffects: true, runs: 2 });
  expect((await prove(AGREE)).sent[1].body).not.toHaveProperty("allowModelJudges");
});

test("a judge that reads more than the answer needs a cost limit", async () => {
  const judged = plan({ judge: { perRun: 1, original: 1, limit: { perRunUsd: 0.01, targets: [] } } }), refused = await prove([...AGREE, "--allow-judges"], { answers: [judged] });
  expect([refused.code, started(refused.sent)]).toEqual([2, 0]);
  expect(refused.text).toContain("can cost up to $0.0300. Add --max-judge-cost-usd X.");
  const dear = await prove([...AGREE, "--allow-judges"], { answers: [plan({ judge: { perRun: 1, original: 0, limit: { perRunUsd: 4, targets: [] } } })] });
  expect(dear.text).toContain("can cost up to $8.0000. The highest limit is $5, so use fewer runs or a cheaper judge");
  const limited = await prove([...AGREE, "--allow-judges", "--max-judge-cost-usd", "0.05"], { answers: [judged, view()] });
  expect(limited.sent[1].body).toMatchObject({ judgeConsent: { maxCalls: 3, maxCostUsd: 0.05 } });
  expect(limited.sent[1].body).not.toHaveProperty("allowModelJudges");
  for (const args of [["--max-judge-cost-usd", "0.05"], ["--allow-judges", "--max-judge-cost-usd", "6"], ["--allow-judges", "--max-judge-cost-usd", "free"]]) expect((await prove([...AGREE, ...args], { answers: [judged] })).sent).toEqual([]);
});

test("text from a run cannot control the terminal", async () => {
  const result = await prove(AGREE, { answers: [plan({ agent: "shop\u001b[2J\u202e" }), view({ problem: "bad\u001b]0;title\u0007\nFixed 2 of 2" }, {}, "couldNotCheck")] });
  expect(result.text).not.toMatch(/[\p{Cf}]|(?!\n)\p{Cc}/u);
  expect(result.text).toContain("bad ]0;title Fixed 2 of 2");
});

test("an agent that Run Phantom cannot start gets the command that works, and nothing starts", async () => {
  const command = "runphantom eval prove --experiment e --case c -- YOUR_COMMAND";
  for (const [own, hint] of [[true, "Replace YOUR_COMMAND with the whole command as you used it"], [false, "Replace YOUR_COMMAND with the command that starts your agent"]] as const) {
    const told = await prove(AGREE, { answers: [plan({ agentReady: false, problem: "Only you can start it again.", terminal: { command, own } })] });
    expect([told.code, started(told.sent)]).toEqual([2, 0]);
    expect(told.text).toContain(`Only you can start it again.\n\n    ${command}\n\n`); expect(told.text).toContain(hint);
  }
  for (const option of ["--stop-after-usd", "--call-timeout", "--trace-wait"]) { const early = await prove([...AGREE, option, "1"]); expect([early.code, early.sent.length]).toEqual([2, 0]); expect(early.text).toContain(`${option} needs your command after --`); }
});

test("a judge for a person's own command always needs a cost limit that can pay for one answer", () => {
  const io = { err() {} }, asked = (judge: FixCheckPlan["judge"], judgeCostUsd: number | null, judges = true) => () => agreeToJudges({ judge }, { runs: 2, judges, judgeCostUsd }, io, true);
  expect(asked({ perRun: 0, original: 0 }, null)()).toBe(0);
  expect(asked({ perRun: 1, original: 0 }, 1, false)).toThrow("--allow-judges");
  expect(asked({ perRun: 1, original: 0 }, null)).toThrow("--max-judge-cost-usd");
  expect(asked({ perRun: 1, original: 0, limit: { perRunUsd: 0.01, minimumUsd: 0.02, targets: [] } }, 0.01)).toThrow("$0.0200");
  expect(asked({ perRun: 1, original: 0, limit: { perRunUsd: 0.01, minimumUsd: 0.02, targets: [] } }, 0.05)()).toBe(2);
  expect(asked({ perRun: 1, original: 0, minimumUsd: 0.02 }, 0)).toThrow("$0.0200");
});

test("the help names the key as well as the ID of a case", async () => {
  const { code, text } = await prove(["--help"]);
  expect([code, text.match(/--case ID\|KEY/g)?.length]).toEqual([0, 3]);
  expect(text).toMatch(/--case ID\|KEY {2,}The failed case: its ID, or its key in the dataset file\./);
});
