import { afterEach, expect, test } from "bun:test";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { EvaluationReport } from "../src/evaluations/report";

let server: Server | undefined;
afterEach(async () => {
  if (!server) return;
  server.closeAllConnections();
  await new Promise<void>(resolve => server!.close(() => resolve()));
  server = undefined;
});

const privateLabel = "private-label | [link](https://example.test) @team\n::error::not-a-check";
function fixture() {
  const report = {
    format: "runphantom-evaluation-report/v1",
    experiment: { id: "candidate", name: privateLabel, status: "completed", evaluationVersion: 1, snapshotVersion: 1, createdAt: 1, completedAt: 2 },
    dataset: { id: "dataset", name: privateLabel, version: 2, hash: "a".repeat(64) },
    summary: { total: 2, pass: 2, fail: 0, inconclusive: 0, passRate: 1 }, gate: { pass: true, reasons: [] as string[] },
    cases: ["alpha", "beta"].map(id => ({ id, name: privateLabel, runId: "private-run", status: "pass" as const,
      checks: [{ status: "pass" as const, source: "code" as const, evaluatorVersion: "code:2", reason: privateLabel }] })),
    comparison: { baselineId: "baseline", candidateId: "candidate", summary: { regressions: 0, improvements: 1, unchanged: 1, inconclusive: 0 },
      metrics: [
        { caseId: "beta", baseline: "fail" as const, deltas: { durationMs: 15, totalTokens: -20, costUsd: 0.002 } },
        { caseId: "alpha", baseline: "pass" as const, deltas: { durationMs: -30, totalTokens: 5, costUsd: null } },
      ] },
  } satisfies EvaluationReport;
  return report;
}

async function cli(report: unknown, args: string[] = ["--format", "markdown"], baseline = true, command = ["scripts/check-evaluation.ts"]) {
  const requests: string[] = [];
  server = createServer((request, reply) => {
    requests.push(request.url!);
    reply.writeHead(200, { "Content-Type": "application/json" }); reply.end(typeof report === "string" ? report : JSON.stringify(report));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const child = Bun.spawn(["bun", ...command, "--experiment", "candidate", "--url", `http://127.0.0.1:${port}`,
    ...(baseline ? ["--baseline", "baseline"] : []), ...args], { cwd: import.meta.dir + "/..", stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr, requests };
}

test("a Markdown gate counts paired observations and never interpolates untrusted names, IDs or explanations", async () => {
  const result = await cli(fixture());
  expect(result.code, result.stderr).toBe(0);
  expect(result.requests).toEqual(["/api/evaluations/experiments/candidate/report?baseline=baseline&include=metrics"]);
  expect(result.stdout).toContain("**PASS**");
  expect(result.stdout).toContain("2 of 2 cases passed");
  expect(result.stdout).toContain("| 0 | 1 | 1 | 0 |");
  expect(result.stdout).toContain("| Duration (ms) | 2/2 | -7.5 | +15 |");
  expect(result.stdout).toContain("| Tokens | 2/2 | -7.5 | +5 |");
  expect(result.stdout).toContain("| Cost (USD) | 1/2 | +0.002 | +0.002 |");
  expect(result.stdout).toContain("| Improved cases | 2 |");
  expect(result.stdout + result.stderr).not.toMatch(/private-|@team|::error::|example\.test|alpha|beta/);
});

test("runphantom eval check gives the same answer as the script, because the installed program has no scripts", async () => {
  const script = await cli(fixture()), program = await cli(fixture(), undefined, undefined, ["src/index.ts", "eval", "check"]);
  expect(program).toEqual(script);
  const help = Bun.spawnSync(["bun", "src/index.ts", "eval", "check", "--help"], { cwd: import.meta.dir + "/.." });
  expect([help.exitCode, help.stdout.toString().split(" --")[0]]).toEqual([0, "Usage: runphantom eval check"]);
});

test("a compact mean never rounds down the maximum used by the gate", async () => {
  const report = fixture();
  report.comparison.metrics[0].deltas.costUsd = 0.00200000001;
  Object.assign(report.comparison.metrics[1].deltas, { costUsd: 0 });
  const result = await cli(report, ["--format", "markdown", "--max-cost-increase-usd", "0.002"]);
  expect(result.code).toBe(1);
  expect(result.stdout).toContain("| Cost (USD) | 2/2 | +0.001 | +0.00200000001 | 0.002 | Fail |");
});

test("a single over-budget case blocks even when the average improved", async () => {
  const result = await cli(fixture(), ["--format", "markdown", "--max-duration-increase-ms", "14", "--max-token-increase", "5"]);
  expect(result.code, result.stderr).toBe(1);
  expect(result.stdout).toContain("**FAIL**");
  expect(result.stdout).toContain("Duration (ms) | 2/2 | -7.5 | +15 | 14 | Fail");
  expect(result.stdout).toContain("Tokens | 2/2 | -7.5 | +5 | 5 | Pass");
  expect(result.stdout).toContain("| Over limit | 2 |");
});

test("missing cost blocks a cost limit, while fully observed metrics can pass at the exact boundary", async () => {
  const result = await cli(fixture(), ["--format", "markdown", "--max-cost-increase-usd", "0.002", "--max-duration-increase-ms", "15"]);
  expect(result.code).toBe(1);
  expect(result.stdout).toContain("| Missing measurements | 1 |");
  expect(result.stdout).toContain("0.002 | Incomplete");
  expect(result.stdout).toContain("15 | Pass");
});

test("a metric-only gate failure appears in JUnit without overriding any case verdict", async () => {
  const result = await cli(fixture(), ["--format", "junit", "--max-token-increase", "0"]);
  expect(result.code).toBe(1);
  expect(result.stdout).toContain('tests="3" failures="0" errors="1"');
  expect(result.stdout).toContain("Experiment quality gate");
  expect(result.stdout).toContain("Tokens");
});

test("the JSON gate does not relax the underlying evidence gate or leak an arbitrary reason to stderr", async () => {
  const report = fixture();
  Object.assign(report.gate, { pass: false, reasons: [privateLabel] });
  const result = await cli(report, ["--max-duration-increase-ms", "15"]);
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout).gate.pass).toBe(false);
  expect(result.stderr).not.toContain("private-label");
});

test("an evaluation without a baseline still has a safe Markdown summary", async () => {
  const result = await cli({ ...fixture(), comparison: null }, ["--format", "markdown"], false);
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("**PASS**");
  expect(result.stdout).not.toMatch(/private-|@team|::error::|Regressions|Cost \(USD\)/);
});

test.each([
  ["--max-cost-increase-usd", "-1"], ["--max-token-increase", "1.5"], ["--max-token-increase", "9007199254740992"],
  ["--max-cost-increase-usd", "0.10000000000000001"], ["--max-duration-increase-ms", "NaN"],
  ["--max-token-increase", "0", "--max-token-increase", "1"],
])("invalid limits are rejected before network access: %s %s", async (...args) => {
  const result = await cli(fixture(), args as string[]);
  expect(result.code).toBe(2);
  expect(result.requests).toHaveLength(0);
});

test("limits require a baseline", async () => {
  const result = await cli(fixture(), ["--max-token-increase", "0"], false);
  expect(result.code).toBe(2);
  expect(result.requests).toHaveLength(0);
});

test.each([["JSON", []], ["JUnit", ["--format", "junit"]], ["Markdown", ["--format", "markdown"]], ["a limit", ["--max-token-increase", "0"]]] as Array<[string, string[]]>)(
  "refuses an experiment as its own baseline before network access: %s", async (_name, args) => {
    const result = await cli(fixture(), [...args, "--baseline", "candidate"], false);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Choose two different experiments");
    expect(result.requests).toHaveLength(0);
  },
);

test.each(['"durationMs":20,"durationMs":0', '"durationMs":1e-500', '"durationMs":0.10000000000000001'])(
  "does not let duplicate or lossy JSON hide over-budget evidence: %s", async fragment => {
    const raw = JSON.stringify(fixture()).replace('"durationMs":15', fragment);
    const result = await cli(raw, ["--format", "markdown", "--max-duration-increase-ms", "1"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).not.toContain("private-label");
  },
);

test("accepts validated frozen provenance without copying it into Markdown", async () => {
  const report = fixture();
  Object.assign(report.cases[0], { agentDefinitions: {
    format: "runphantom-agent-definitions/v1", records: [], observedRecords: 0, omittedRecords: 0, unavailableAttributes: 1, complete: false,
  } });
  const result = await cli(report);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).not.toContain("runphantom-agent-definitions");
});

const invalid: Array<[string, (report: ReturnType<typeof fixture>) => void]> = [
  ["counterfeit provenance", report => { Object.assign(report.cases[0], { agentDefinitions: { raw: privateLabel } }); }],
  ["missing completion", report => { Object.assign(report.experiment, { completedAt: null }); }],
  ["missing metric rows", report => { Reflect.deleteProperty(report.comparison, "metrics"); }],
  ["partial coverage", report => { report.comparison.metrics.pop(); }],
  ["duplicate case", report => { report.comparison.metrics[1].caseId = "beta"; }],
  ["unknown case", report => { report.comparison.metrics[1].caseId = "unknown"; }],
  ["unsafe token count", report => { report.comparison.metrics[1].deltas.totalTokens = 1.25; }],
  ["unknown delta", report => { Object.assign(report.comparison.metrics[1].deltas, { unsafe: privateLabel }); }],
  ["extra raw fields", report => { Object.assign(report.comparison.metrics[0], { prompt: privateLabel }); }],
  ["missing cost", report => { Reflect.deleteProperty(report.comparison.metrics[1].deltas, "costUsd"); }],
  ["wrong baseline status", report => { Object.assign(report.comparison.metrics[1], { baseline: "other" }); }],
  ["inconsistent summary", report => { Object.assign(report.comparison.summary, { improvements: 2, unchanged: 0 }); }],
];
test.each(invalid)("refuses invalid comparison detail: %s", async (_name, mutate) => {
  const report = fixture(); mutate(report);
  const result = await cli(report);
  expect(result.code).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).not.toContain("private-label");
});
