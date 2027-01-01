import { describe, expect, test } from "bun:test";
import { caseRows, cellText, changedCases, checkGroup, firstChange, gateCommand, groupCell, linkedCase, readChange, signed, sortRows } from "../app/src/components/evaluations/results-model";
import { readLimits } from "../app/src/components/evaluations/GateLine";
import { gateEvidence } from "../src/evaluations/gate";
import { comparePasses } from "../src/evaluations/compare-new-cases";
import { everyRule } from "./helpers/evaluation-w3-d";
import { batch, checked, lettered, measure, missing, side } from "./helpers/evaluation-w3-c";

describe("the results table", () => {
  test("puts every kind of check in a column", () => {
    expect(new Set(everyRule.map(checkGroup))).toEqual(new Set(["response", "tools", "limits", "judge", "code"]));
    expect(checkGroup({ kind: "value", from: { in: "toolResult", tool: "a", path: "", calls: "any" }, test: { is: "exists" } })).toBe("tools");
  });
  test("a cell never hides an unknown check behind passed ones", () => {
    const cell = (letters: string) => groupCell(checked("c1", letters, "r"), "response")!;
    expect(["pp", "pi", "pif", "p", "f"].map(letters => cellText(cell(letters)))).toEqual(["2 passed", "1 of 2 could not be checked", "1 of 3 failed", "Passed", "Failed"]);
    expect(groupCell(checked("c1", "p", "r"), "judge")).toBeNull();
  });
  test("a batch gives each case the verdict of all its runs, whichever pass is open", () => {
    const passes = batch("b", ["pp", "pf", "pf"], 2), evidence = gateEvidence({ id: passes[0].id, passes }, null, measure);
    const rows = caseRows(passes[0].results, [], evidence);
    expect(rows.map(row => [row.status, row.runs, row.needed])).toEqual([["pass", ["pass", "pass", "pass"], 2], ["fail", ["pass", "fail", "fail"], 2]]);
  });
  test("a case without a run stays in the table as unknown", () => {
    const one = { ...lettered("e", "p"), partial: { missing: [missing("c2", "noRun")] } };
    expect(caseRows(one.results, one.partial.missing, undefined).map(row => [row.caseId, row.status, row.missing])).toEqual([["c1", "pass", null], ["c2", "inconclusive", "noRun"]]);
    expect(caseRows(one.results, [{ ...one.partial.missing[0], detail: "The agent did not reply." }], undefined)[1].detail).toBe("The agent did not reply.");
  });
  test("failures come first, and an unknown number is last both ways", () => {
    const rows = caseRows(lettered("e", "pfip", {}, { 1: { tokens: 5 }, 2: { tokens: null }, 3: { tokens: 9 } }).results, [], undefined), ids = (list: typeof rows) => list.map(row => row.caseId).join();
    expect(ids(sortRows(rows, null, true))).toBe("c2,c3,c1,c4"); expect(ids(sortRows(rows, null, false))).toBe("c1,c2,c3,c4");
    expect(ids(sortRows(rows, { key: "tokens", descending: true }, true))).toBe("c4,c3,c1,c2"); expect(ids(sortRows(rows, { key: "tokens", descending: false }, true))).toBe("c1,c3,c4,c2");
  });
});

describe("the comparison", () => {
  test("separates cases that still fail from those that still pass, and opens what got worse", () => {
    const compared = comparePasses(side(lettered("a", "ppffi", { gate: { minPassRate: 1, mustPassTags: [] } })), side(lettered("b", "pffpp")), measure), cases = changedCases(compared);
    expect(cases.map(item => item.change)).toEqual(["stillPassing", "regression", "stillFailing", "fixed", "notCompared"]);
    expect(firstChange(cases)).toBe("regression"); expect(firstChange(cases.filter(item => item.change !== "regression"))).toBe("stillFailing"); expect(firstChange([])).toBe("all");
  });
  test("a link opens the group of its case, and never passes another case off as the linked one", () => {
    const cases = changedCases(comparePasses(side(lettered("a", "pp", { gate: { minPassRate: 1, mustPassTags: [] } })), side(lettered("b", "pf")), measure));
    expect(linkedCase(cases, "c1", "")).toEqual({ change: "stillPassing", hidden: null, missing: false });
    expect(linkedCase(cases, "c1", "regression")).toMatchObject({ change: "regression", hidden: { caseId: "c1" }, missing: false });
    expect(linkedCase(cases, "gone", "")).toEqual({ change: "regression", hidden: null, missing: true });
    expect(linkedCase(cases, "", "")).toEqual({ change: "regression", hidden: null, missing: false });
  });
  test("old links still open their group", () => {
    expect(["improvement", "inconclusive", "regression", "unchanged", ""].map(readChange)).toEqual(["fixed", "notCompared", "regression", "", ""]);
  });
  test("numbers always carry a sign, and an unknown one is not zero", () => {
    expect([signed(876), signed(-120, " ms"), signed(0), signed(null)]).toEqual(["+876", "−120 ms", "±0", null]);
  });
  test("the copied command repeats the limits in a form that the command accepts", () => {
    const source = 'bun --cwd="/path/to/Run-Phantom" src/index.ts';
    expect(gateCommand("c", "approved", { costUsd: 0.0000001, totalTokens: 1000 })).toBe(`${source} eval check --experiment c --baseline approved --max-token-increase 1000 --max-cost-increase-usd 0.0000001 --format markdown`);
    expect(gateCommand("c", null, { costUsd: 1 })).toBe(`${source} eval check --experiment c --format markdown`);
    for (const usual of ["http://127.0.0.1:5947", "http://localhost:5947"]) expect(gateCommand("c", null, {}, usual)).toBe(`${source} eval check --experiment c --format markdown`);
    expect(gateCommand("c", "b", {}, "http://127.0.0.1:6001")).toBe(`${source} eval check --experiment c --baseline b --url http://127.0.0.1:6001 --format markdown`);
    expect(gateCommand("c", null, {}, undefined, { runtime: "source", folder: "/my work/it's $5" })).toBe("bun --cwd='/my work/it'\\''s $5' src/index.ts eval check --experiment c --format markdown");
    expect(gateCommand("c", "b", {}, "http://127.0.0.1:5947", { runtime: "binary" })).toBe("runphantom eval check --experiment c --baseline b --format markdown");
    expect(gateCommand("c", null, {}, undefined, { runtime: "binary", program: "/opt/bin/runphantom" })).toBe("/opt/bin/runphantom eval check --experiment c --format markdown");
    expect(readLimits({ totalTokens: "1.5", durationMs: "250", costUsd: " " })).toEqual({ limits: { durationMs: 250 }, invalid: ["Most extra tokens per case"] });
  });
});
