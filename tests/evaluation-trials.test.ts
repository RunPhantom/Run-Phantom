import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, getDrizzleDb } from "../src/db";
import { snapshotRun } from "../src/evaluations/snapshot";
import { analyzeTrials, parseTrialSelection, MAX_TRIAL_ACQUISITION_BYTES } from "../src/evaluations/trials";
import { addReview, insertExperiment, readExperimentSelection } from "../src/evaluations/store";
import { evaluateRule } from "../src/evaluations/rules";
import type { DatasetCase, Experiment, Status } from "../src/evaluations/protocol";

function experiment(id: string, outcomes: Status[] = ["pass"]): Experiment {
  const results = outcomes.map((status, index) => {
    const runId = `${id}-run-${index}`;
    const snapshot = snapshotRun({ id: runId, name: "Private input label" }, [{ id: "root", run_id: runId, name: "agent", span_type: "AGENT_ROOT", status: "OK", input_payload: "private input", output_payload: "private output", attributes: "{}", start_time_ms: 1, end_time_ms: 2 }]);
    const item: DatasetCase = { id: `case-${index}`, name: `Case ${index}`, input: "private input", sourceRunId: null, sourceSpanId: null, sourceOutput: null, tags: [], rules: [{ kind: "output", operation: "equals", value: "private output" }], sourceCapturedAt: null, sourceRedacted: false, sourceTruncated: false, sourceSnapshotVersion: null };
    const check = evaluateRule(item.rules[0], snapshot); check.status = status;
    return { caseId: item.id, caseName: item.name, runId, inputMatch: "match" as const, status, checks: [check], snapshot, case: item };
  });
  return { id, name: id, evaluationVersion: 1, snapshotVersion: 1, datasetId: "dataset", datasetName: "Dataset", datasetVersion: 2, datasetHash: "hash", status: "completed", verdict: outcomes.includes("fail") ? "fail" : outcomes.includes("inconclusive") ? "inconclusive" : "pass", createdAt: 1, completedAt: 2, results,
    summary: { total: outcomes.length, pass: 0, fail: 0, inconclusive: 0, passRate: 0 }, error: null };
}
function analyze(values: Experiment[]) { return analyzeTrials(values.map(item => item.id), (_ids, consume) => values.forEach(consume)); }

describe("repeated trial evidence", () => {
  test("separates consistent, mixed and unresolved cases without treating unknown outcomes as failures", () => {
    const result = analyze([
      experiment("a", ["pass", "fail", "pass", "fail", "pass", "inconclusive"]),
      experiment("b", ["pass", "fail", "fail", "inconclusive", "fail", "inconclusive"]),
      experiment("c", ["pass", "fail", "pass", "fail", "inconclusive", "inconclusive"]),
    ]);
    expect(result.patterns).toEqual({ alwaysPassed: 1, sometimesPassed: 1, neverPassed: 1, unresolved: 3 });
    expect(result.cases.map(item => item.pattern)).toEqual(["alwaysPassed", "neverPassed", "sometimesPassed", "unresolved", "unresolved", "unresolved"]);
    expect(result.cases[3].checks).toEqual([{ kind: "output", failedTrials: [0, 2] }]);
    expect(result.cases[5].checks[0].failedTrials).toEqual([]);
    expect(result.reviews).toEqual({ agree: 0, falsePass: 0, falseFail: 0, excluded: 0 });
  });
  test("tracks each exact check position in selection order even for repeated rule kinds", () => {
    const values = ["a", "b", "c"].map(id => experiment(id, ["fail", "pass"]));
    for (const item of values) {
      const first = item.results[0];
      first.case.rules.push({ kind: "output", operation: "contains", value: "private second check" });
      first.checks.push({ ...first.checks[0], status: item.id === "b" ? "pass" : "fail" });
    }
    values[1].results.reverse();
    const before = JSON.stringify(values);
    const result = analyzeTrials(["a", "c", "b"], (_ids, consume) => [...values].reverse().forEach(consume));
    expect(result.cases.find(item => item.caseId === "case-0")!.checks).toEqual([
      { kind: "output", failedTrials: [0, 1, 2] }, { kind: "output", failedTrials: [0, 1] },
    ]);
    expect(JSON.stringify(result)).not.toContain("private");
    expect(JSON.stringify(values)).toBe(before);
    values[1].results[1].case.rules[1] = { kind: "output", operation: "contains", value: "different expectation" };
    expect(() => analyze(values)).toThrow("identical");
  });
  test("the full matrix keeps all failed checks within the compact export limit", () => {
    const trials = Array.from({ length: 20 }, (_, index) => experiment(String(index), Array(50).fill("fail")));
    for (const trial of trials) for (const row of trial.results) {
      row.case.rules = Array(8).fill(row.case.rules[0]);
      row.checks = Array(8).fill(row.checks[0]);
    }
    const report = analyze(trials);
    expect(report.patterns.neverPassed).toBe(50);
    expect(report.summary.fail).toBe(1000);
    expect(report.cases[49].checks[7].failedTrials).toEqual(Array.from({ length: 20 }, (_, index) => index));
    expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThan(1024 * 1024);
  });
  test("keeps every selected outcome and independently reconciles denominators and missing-evidence bounds", () => {
    const result = analyze([experiment("a", ["pass", "pass"]), experiment("b", ["fail", "pass"]), experiment("c", ["inconclusive", "fail"])]);
    expect(result.cases[0].counts).toEqual({ total: 3, pass: 1, fail: 1, inconclusive: 1, passRate: 1 / 3, resolvedCoverage: 2 / 3, unresolvedBounds: { lower: 1 / 3, upper: 2 / 3 } });
    expect(result.cases[1].counts).toEqual({ total: 3, pass: 2, fail: 1, inconclusive: 0, passRate: 2 / 3, resolvedCoverage: 1, unresolvedBounds: { lower: 2 / 3, upper: 2 / 3 } });
    expect(result.summary).toEqual({ total: 6, pass: 3, fail: 2, inconclusive: 1, passRate: .5, resolvedCoverage: 5 / 6, unresolvedBounds: { lower: .5, upper: 2 / 3 } });
    expect(result.gate.pass).toBe(false);
    expect(JSON.stringify(result)).not.toContain("private input"); expect(JSON.stringify(result)).not.toContain("private output");
  });
  test("small exhaustive outcomes bound every completion of unknown evidence", () => {
    const states: Status[] = ["pass", "fail", "inconclusive"];
    for (const a of states) for (const b of states) for (const c of states) {
      const statuses = [a, b, c]; const result = analyze(statuses.map((status, index) => experiment(String(index), [status])));
      const unknown = statuses.filter(status => status === "inconclusive").length;
      const completions = Array.from({ length: 2 ** unknown }, (_, mask) => {
        let index = 0; return statuses.filter(status => status === "pass" || status === "inconclusive" && Boolean(mask & (1 << index++))).length / 3;
      });
      expect(result.summary.unresolvedBounds).toEqual({ lower: Math.min(...completions), upper: Math.max(...completions) });
      expect(result.gate.pass).toBe(statuses.every(status => status === "pass"));
    }
  });
  test("cancellation and execution errors keep preserved passes but deny the trial gate", () => {
    for (const field of ["cancelled", "error"]) {
      const value = experiment("b"); if (field === "cancelled") value.status = "cancelled"; else value.error = "execution interrupted";
      const result = analyze([experiment("a"), value]); expect(result.summary.passRate).toBe(1); expect(result.gate.pass).toBe(false);
    }
    const missing = experiment("missing"); missing.results[0].inputMatch = "unavailable";
    expect(analyze([experiment("a"), missing]).summary.inconclusive).toBe(1);
  });
  test("rejects duplicates, active/missing trials and incompatible frozen definitions", () => {
    expect(() => parseTrialSelection({ experimentIds: ["a", "a"] })).toThrow("only once");
    expect(() => parseTrialSelection({ experimentIds: ["a"] })).toThrow("at least two");
    expect(() => parseTrialSelection({ experimentIds: Array.from({ length: 21 }, (_, n) => String(n)) })).toThrow("at most 20");
    expect(() => parseTrialSelection({ experimentIds: ["a", "b"], latest: true })).toThrow("unsupported");
    const duplicate = experiment("b"); duplicate.results[0].runId = "a-run-0";
    expect(() => analyze([experiment("a"), duplicate])).toThrow("same captured run");
    for (const status of ["queued", "running"] as const) { const value = experiment("b"); value.status = status; expect(() => analyze([experiment("a"), value])).toThrow("terminal"); }
    for (const field of ["datasetId", "datasetVersion", "datasetHash", "evaluationVersion", "snapshotVersion"] as const) {
      const value = experiment("b"); (value as unknown as Record<string, unknown>)[field] = `${value[field]}-changed`;
      expect(() => analyze([experiment("a"), value])).toThrow("identical");
    }
    const evaluator = experiment("b"); evaluator.results[0].checks[0].evaluatorVersion = "code:1";
    expect(() => analyze([experiment("a"), evaluator])).toThrow("identical");
    expect(() => analyzeTrials(["a", "missing"], (_ids, consume) => consume(experiment("a")))).toThrow("not found");
  });
  test("case and trial order cannot change identity, and malformed membership cannot pass", () => {
    const a = experiment("a", ["pass", "fail"]), b = experiment("b", ["fail", "pass"]); b.results.reverse();
    const result = analyzeTrials(["a", "b"], (_ids, consume) => { consume(b); consume(a); });
    expect(result.trials.map(item => item.experimentId)).toEqual(["a", "b"]);
    expect(result.cases.find(item => item.caseId === "case-0")!.outcomes.map(item => item.status)).toEqual(["pass", "fail"]);
    b.results[0] = b.results[1]; expect(() => analyze([a, b])).toThrow("inconsistent");
  });
  test("Unicode collation equivalence cannot make reordered identical case sets incompatible", () => {
    const a = experiment("a", ["pass", "pass"]), b = experiment("b", ["pass", "pass"]);
    for (const value of [a, b]) for (const [index, caseId] of ["é", "e\u0301"].entries()) { value.results[index].caseId = caseId; value.results[index].case.id = caseId; }
    b.results.reverse(); expect(analyze([a, b]).summary.pass).toBe(4);
  });
  test("old numeric evaluator evidence remains frozen and incompatible with the corrected version", () => {
    const old = experiment("old"), current = experiment("current"); old.results[0].checks[0].evaluatorVersion = "code:1";
    const prior = JSON.stringify(old);
    expect(current.results[0].checks[0].evaluatorVersion).toBe("code:2");
    expect(() => analyze([old, current])).toThrow("evaluator versions"); expect(JSON.stringify(old)).toBe(prior);
  });
});

describe("repeated trial bounded frozen acquisition", () => {
  let directory: string, oldDb: string | undefined;
  beforeEach(() => { directory = mkdtempSync(path.join(tmpdir(), "rp-trials-")); oldDb = process.env.RUNPHANTOM_DB_PATH; closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "test.db"); });
  afterEach(() => { closeDb(); if (oldDb === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = oldDb; rmSync(directory, { recursive: true, force: true }); });
  test("retained frozen rows are enough without any live dataset or run", () => {
    insertExperiment(experiment("a"), "a"); insertExperiment(experiment("b"), "b");
    expect(analyzeTrials(["a", "b"], readExperimentSelection).summary.pass).toBe(2);
    expect(() => analyzeTrials(["a", "gone"], readExperimentSelection)).toThrow("not found");
  });
  test("only the latest case review is paired, with deterministic ties and no notes or changed verdicts", () => {
    const normal = experiment("a", ["pass", "fail", "inconclusive", "pass"]);
    const cancelled = experiment("b", ["pass", "fail", "pass", "pass"]); cancelled.status = "cancelled";
    const interrupted = experiment("c", ["fail", "pass", "pass", "pass"]); interrupted.error = "private error";
    for (const value of [normal, cancelled, interrupted]) insertExperiment(value, value.id);
    const before = analyzeTrials(["a", "b", "c"], readExperimentSelection);
    const review = (experimentId: string, index: number, rating: "pass" | "fail") =>
      addReview(experimentId, { caseId: `case-${index}`, rating, note: "private correction" });
    review("a", 0, "pass"); review("a", 0, "fail");
    review("a", 1, "pass"); review("a", 2, "fail"); review("b", 0, "pass"); review("c", 0, "pass");
    const insert = getDrizzleDb().$client.query("INSERT INTO evaluation_reviews (id, experiment_id, case_id, rating, note, created_at) VALUES (?, 'a', 'case-3', ?, 'private tie', 23)");
    insert.run("a", "fail"); insert.run("z", "pass");
    const result = analyzeTrials(["a", "b", "c"], readExperimentSelection);
    expect(result.reviews).toEqual({ agree: 1, falsePass: 1, falseFail: 1, excluded: 3 });
    expect(result.cases[0].outcomes.map(item => item.review)).toEqual(["falsePass", "excluded", "excluded"]);
    expect(result.cases[1].outcomes.map(item => item.review)).toEqual(["falseFail", null, null]);
    expect(result.summary).toEqual(before.summary);
    expect(result.gate).toEqual(before.gate);
    expect(JSON.stringify(result)).not.toContain("private");
  });
  test("malformed ratings are refused rather than classified as disagreements", () => {
    for (const id of ["a", "b"]) insertExperiment(experiment(id), id);
    getDrizzleDb().$client.query("INSERT INTO evaluation_reviews VALUES ('bad', 'a', 'case-0', 'unknown', '', 1)").run();
    expect(() => analyzeTrials(["a", "b"], readExperimentSelection)).toThrow("rating is invalid");
  });
  test("UTF-8 aggregate storage is rejected before JSON parsing or consumer access", () => {
    for (const id of ["a", "b", "c"]) insertExperiment(experiment(id), id);
    const text = JSON.stringify({ payload: "界".repeat(Math.ceil(MAX_TRIAL_ACQUISITION_BYTES / 9)) });
    getDrizzleDb().$client.query("UPDATE evaluation_experiments SET data=?").run(text);
    const parse = spyOn(JSON, "parse"); let consumed = 0;
    try { expect(() => readExperimentSelection(["a", "b", "c"], () => { consumed++; })).toThrow("64 MiB"); expect(consumed).toBe(0); expect(parse).not.toHaveBeenCalled(); }
    finally { parse.mockRestore(); }
  });
});
