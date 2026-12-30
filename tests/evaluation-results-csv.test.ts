import { expect, test } from "bun:test";
import { resultsCsv } from "../app/src/components/evaluations/results-csv";
import { readCaseFile } from "../src/evaluations/case-import";
import type { Review } from "../src/evaluations/protocol";
import { batch, caseResult, experiment, missing } from "./helpers/evaluation-w3-c";

const read = (csv: string) => {
  const { rows, rejected } = readCaseFile(csv.replace(/^\uFEFF/, ""), "csv");
  expect(rejected).toEqual([]);
  return rows.map(row => Object.fromEntries(row.cells));
};
const review = (caseId: string, rating: Review["rating"], note: string, createdAt: number): Review => ({ id: `${caseId}-${createdAt}`, experimentId: "one", caseId, rating, note, createdAt });

test("a table holds text, numbers and reasons as they were saved", () => {
  const failed = caseResult("a", "fail", { name: 'Refund "late", twice', tags: ["billing", "vip"], tokens: 0 });
  failed.case.input = "First line\nSecond, line"; failed.case.expectedAnswer = "No";
  failed.snapshot.output.value = "Größe: 5 €"; failed.snapshot.metrics.costUsd = 0.00012;
  const csv = resultsCsv([experiment("one", [failed, caseResult("b", "pass", { tokens: null })], { partial: { missing: [missing("c", "noRun")] } })], new Map());
  expect(csv.startsWith('\uFEFF"Case","Tags","Result",')).toBe(true);
  const [first, second, third] = read(csv);
  expect(first).toMatchObject({ Case: 'Refund "late", twice', Tags: "billing, vip", Result: "Failed", Input: "First line\nSecond, line", "Expected answer": "No", Response: "Größe: 5 €", "Response status": "Complete", "Time (ms)": "10", Tokens: "0", "Cost (USD)": "0.00012", "Cost source": "Reported", Run: "1", "Case ID": "a", "Run ID": "run-a" });
  expect(first["Not passed"]).toContain("Checked");
  // A number nobody knows is empty, never zero.
  expect(second).toMatchObject({ Result: "Passed", "Not passed": "", Tokens: "", "Cost (USD)": "", "Cost source": "" });
  failed.snapshot.metrics.costEstimated = true;
  expect(read(resultsCsv([experiment("one", [failed])], new Map()))[0]).toMatchObject({ "Cost (USD)": "0.00012", "Cost source": "List prices" });
  expect(third).toMatchObject({ Case: "Case c", Result: "Could not check", "Not passed": "No run was given for this case.", "Response status": "", "Cost source": "", Run: "1", "Case ID": "c", "Run ID": "" });
});

test("the table says when a response is empty, cut or missing, and why a case has no result", () => {
  const results = (["Complete", "Empty", "Maybe not complete", "Unavailable"] as const).map((state, index) => {
    const result = caseResult(`c${index}`, "pass"), { output } = result.snapshot;
    output.value = { Complete: "Yes", Empty: "", "Maybe not complete": "Yes, bec", Unavailable: null }[state];
    if (state === "Maybe not complete") output.complete = false;
    return result;
  });
  const rows = read(resultsCsv([experiment("one", results, { partial: { missing: [missing("x", "newCase"), missing("y", "notSelected")] } })], new Map()));
  expect(rows.map(row => row["Response status"])).toEqual(["Complete", "Empty", "Maybe not complete", "Unavailable", "", ""]);
  expect(rows.slice(4).map(row => row["Not passed"])).toEqual(["This case was added later and has no run yet.", "This case was left out."]);
});

test("a judge's explanation of what was not met is in the table", () => {
  const judged = caseResult("a", "fail");
  judged.case.rules = [{ kind: "rubric", provider: "openai", model: "gpt-6-luna", rubric: "Requirements", threshold: 1, requirements: [{ id: "r1", text: "Is polite" }, { id: "r2", text: "Names the limit" }] }];
  judged.checks = [{ ...judged.checks[0], source: "llm", reason: "Not met.", evaluatorVersion: "rubric:3", requirements: [{ id: "r1", met: "yes", note: "It says please." }, { id: "r2", met: "no", note: "The limit is missing." }] }];
  const [row] = read(resultsCsv([experiment("one", [judged])], new Map()));
  expect(row["Not passed"]).toEndWith("Not met. The limit is missing.");
});

test("text that a spreadsheet would run stays text", () => {
  const results = ["=HYPERLINK(\"http://x\")", "+1", "-1", "@SUM(A1)", "\t=1", " =1", "\u00a0=1", "\u200b=1", "\n=1", "＝1", "plain = text", "ok;=1+1"].map((reply, index) => {
    const result = caseResult(`c${index}`, "pass");
    result.snapshot.output.value = reply;
    return result;
  });
  const csv = resultsCsv([experiment("one", results)], new Map());
  expect(csv).toContain('"ok;=1+1"');
  expect(read(csv).map(row => row.Response)).toEqual(["'=HYPERLINK(\"http://x\")", "'+1", "'-1", "'@SUM(A1)", "'\t=1", "' =1", "'\u00a0=1", "'\u200b=1", "'\n=1", "'＝1", "plain = text", "ok;=1+1"]);
});

test("every run of a batch has its rows in order, and the latest review stands", () => {
  const passes = batch("b", ["pf", "pp"]);
  const rows = read(resultsCsv([passes[1], passes[0]], new Map([[passes[0].id, [review("c2", "pass", "Newer", 2), review("c2", "fail", "Older", 1)]]])));
  expect(rows.map(row => [row.Run, row["Case ID"], row.Result, row["Human review"], row["Review note"]])).toEqual([
    ["1", "c1", "Passed", "", ""], ["1", "c2", "Failed", "Pass", "Newer"], ["2", "c1", "Passed", "", ""], ["2", "c2", "Passed", "", ""]]);
});
