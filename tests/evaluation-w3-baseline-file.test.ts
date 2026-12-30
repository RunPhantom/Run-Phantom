import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { baselineFileOf, baselineFileProblem, baselineSide, definitionsOf, formatBaselineFile, parseBaselineFile, readBaselineFile, type BaselineFile } from "../src/evaluations/baseline-file";
import { baselineBytes, baselinePath, requireBaseline, writeBaseline } from "../src/evaluations/baseline-file-disk";
import { DATASET_FILE_FORMAT, savedFileCase } from "../src/evaluations/dataset-file";
import { evaluatorVersion } from "../src/evaluations/evaluator-versions";
import { decideGate, gateEvidence } from "../src/evaluations/gate";
import type { CaseResult, DatasetCase, DatasetFileV2, DatasetRevision, Experiment, Rule, Status } from "../src/evaluations/protocol";
import { caseResult, experiment, measure, side } from "./helpers/evaluation-w3-c";

const RULES: Rule[] = [{ kind: "json" }, { kind: "toolCount", name: "refund", groupBy: "", max: 1 }];
const cases = (count = 2, rules = RULES): DatasetCase[] => Array.from({ length: count }, (_, index) => ({ ...caseResult(`id-${index}`, "pass").case, name: `Secret name ${index}`, input: `Private prompt ${index}`, key: `case-${index}`, rules }));
const revisionOf = (items: DatasetCase[]): DatasetRevision => ({ datasetId: "dataset", datasetName: "Support agent", version: 6, hash: "hash-6", cases: items, createdAt: 1 });
const datasetOf = (items: DatasetCase[]): DatasetFileV2 => ({ format: DATASET_FILE_FORMAT, key: "support", name: "Support", cases: items.map(item => savedFileCase(item, item.key!)) });
const all = (statuses: Status[]): Status => statuses.includes("fail") ? "fail" : statuses.includes("inconclusive") ? "inconclusive" : "pass";
function graded(id: string, items: DatasetCase[], statuses: Status[][], change: (result: CaseResult, index: number) => CaseResult = result => result, extra: Partial<Experiment> = {}): Experiment {
  return experiment(id, items.map((item, index) => {
    const base = caseResult(item.id, all(statuses[index]), { runId: `${id}-${index}`, name: item.name, tags: item.tags });
    return change({ ...base, case: item, checks: item.rules.map((rule, at) => ({ ...base.checks[0], status: statuses[index][at], evaluatorVersion: evaluatorVersion(rule), reason: "The reply was SECRET" })) }, index);
  }), extra);
}
const APPROVED = { approvedAt: Date.UTC(2026, 11, 24, 9), note: "Checked by hand", approvedBy: "Dana" };
const items = cases(), PASSED: Status[][] = [["pass", "pass"], ["pass", "pass"]];
const save = (statuses = PASSED, from = items, change?: Parameters<typeof graded>[3]) => baselineFileOf(graded("base", from, statuses, change), datasetOf(from), revisionOf(from), APPROVED);

describe("the baseline file", () => {
  test("holds verdicts, versions and measurements in a stable form, and nothing private", () => {
    const file = save([["pass", "pass"], ["fail", "pass"]], items, (result, index) => ({ ...result, snapshot: { ...result.snapshot, metrics: { ...result.snapshot.metrics, durationMs: 1200.5, totalTokens: index ? null : 340, costUsd: index ? 1e-7 : .0123 } } })), text = formatBaselineFile(file);
    expect(text).toBe(`{
  "format": "runphantom-baseline/v1",
  "dataset": "support",
  "definitions": "${definitionsOf(datasetOf(items).cases)}",
  "approvedAt": "2026-12-24T09:00:00.000Z",
  "approvedBy": "Dana",
  "note": "Checked by hand",
  "evaluationVersion": 1,
  "snapshotVersion": 1,
  "cases": [
    {
      "key": "case-0",
      "verdict": "pass",
      "checks": [
        { "kind": "json", "version": "code:2", "runs": ["pass"] },
        { "kind": "toolCount", "version": "toolcount:2", "runs": ["pass"] }
      ],
      "runs": [
        { "run": "${file.cases[0].runs[0].run}", "durationMs": 1200.5, "totalTokens": 340, "costUsd": 0.0123 }
      ]
    },
    {
      "key": "case-1",
      "verdict": "fail",
      "checks": [
        { "kind": "json", "version": "code:2", "runs": ["fail"] },
        { "kind": "toolCount", "version": "toolcount:2", "runs": ["pass"] }
      ],
      "runs": [
        { "run": "${file.cases[1].runs[0].run}", "durationMs": 1200.5, "costUsd": 1e-7 }
      ]
    }
  ],
  "digest": "${file.digest}"
}
`);
    expect(readBaselineFile(text)).toEqual(file);
    expect(text).not.toMatch(/secret|private|base-0|id-0|dataset"?:? ?"?hash/i);
    // Git may change the line ends, and a formatter the spaces. Neither changes what was approved.
    expect(readBaselineFile(`\uFEFF${text.replaceAll("\n", "\r\n")}`)).toEqual(file);
    expect(readBaselineFile(JSON.stringify(JSON.parse(text)))).toEqual(file);
  });
  test("says when a cost holds list prices, and a changed mark is refused", () => {
    const priced = (costEstimated?: true) => save(PASSED, items, result => ({ ...result, snapshot: { ...result.snapshot, metrics: { ...result.snapshot.metrics, costUsd: .0123, ...(costEstimated ? { costEstimated } : {}) } } }));
    const file = priced(true), text = formatBaselineFile(file);
    expect(text).toContain('"costUsd": 0.0123, "costEstimated": true }');
    expect(formatBaselineFile(priced())).not.toContain("costEstimated");
    expect(readBaselineFile(text)).toEqual(file);
    expect(baselineSide(file, revisionOf(items), side(graded("now", items, PASSED))).passes[0].results[0].snapshot.metrics).toMatchObject({ costUsd: .0123, costEstimated: true });
    for (const edit of [text.replace(', "costEstimated": true', ""), text.replace('"costEstimated": true', '"costEstimated": false')]) expect(() => readBaselineFile(edit)).toThrow("The baseline file was edited or is damaged");
  });
  test("neither the order nor the name of a case changes the file, and one changed verdict changes few lines", () => {
    const moved = [{ ...items[1], name: "Other" }, items[0]], ownRun = (result: CaseResult) => ({ ...result, runId: `run of ${result.caseId}` });
    expect(formatBaselineFile(save(PASSED, moved, ownRun))).toBe(formatBaselineFile(save(PASSED, items, ownRun)));
    const before = formatBaselineFile(save()).split("\n"), after = formatBaselineFile(save([["pass", "pass"], ["fail", "pass"]])).split("\n");
    expect(before.filter((line, index) => line !== after[index])).toHaveLength(3);
  });

  test("every edit and every cut is refused", () => {
    const text = formatBaselineFile(save([["pass", "pass"], ["fail", "pass"]]));
    for (let length = 0; length < text.trimEnd().length; length++) expect(() => readBaselineFile(text.slice(0, length))).toThrow(/baseline file/i);
    const lines = text.split("\n");
    for (let index = 0; index < lines.length - 1; index++) {
      const without = lines.filter((_, at) => at !== index).join("\n");
      expect(() => readBaselineFile(without)).toThrow(/baseline file/i);
    }
    for (const [from, to] of [["\"fail\"", "\"pass\""], ["code:2", "code:1"], ["2026-12-24", "2026-12-25"], ["Dana", "Eve"], ["Checked", "Hacked"], ["\"snapshotVersion\": 1", "\"snapshotVersion\": 2"], ["case-1", "case-2"], ["{\n", "{\n  \"extra\": 1,\n"], ["\"dataset\": \"support\"", "\"dataset\": \"support\", \"dataset\": \"support\""]]) {
      expect(text).toContain(from);
      expect(() => readBaselineFile(text.replace(from, to))).toThrow(/Restore it from your repository/);
      expect(() => readBaselineFile(text.replaceAll(from, to))).toThrow(/Restore it from your repository/);
    }
    // Two approvals that Git could not merge.
    expect(() => readBaselineFile(text.replace("  \"approvedBy\"", "<<<<<<< HEAD\n  \"approvedBy\""))).toThrow("is not valid JSON");
    expect(() => readBaselineFile(text.replace("baseline/v1", "baseline/v0"))).toThrow(/has the format runphantom-baseline\/v0/);
    expect(() => readBaselineFile(text.replace("baseline/v1", "baseline/v2"))).toThrow(/Use the version that saved it/);
    expect(() => readBaselineFile(JSON.stringify({ format: "runphantom-baseline/\u001b[31mPassed.\n" }))).toThrow("This is not a baseline file");
    for (const value of [null, [], "x", {}, { format: DATASET_FILE_FORMAT }]) expect(() => parseBaselineFile(value)).toThrow("This is not a baseline file");
  });

  test("another dataset, case, check, input, tag, answer or version leaves no decision and says what to do", () => {
    const file = save(), dataset = datasetOf(items), [first, second] = dataset.cases;
    expect(baselineFileProblem(file, dataset)).toBeNull();
    expect(baselineFileProblem(file, { ...dataset, cases: [second, { ...first, name: "Renamed" }] })).toBeNull();
    expect(baselineFileProblem(file, { ...dataset, key: "other" })).toContain("belongs to the dataset support");
    expect(baselineFileProblem(file, { ...dataset, cases: [first] })).toContain("(removed: case-1). Run the dataset, approve the result");
    expect(baselineFileProblem(file, { ...dataset, cases: [first, { ...second, key: "new" }] })).toContain("(added: new; removed: case-1)");
    for (const change of [{ input: "Other" }, { tags: ["money"] }, { expectedAnswer: "4" }, { rules: [RULES[0]] }, { rules: [...RULES].reverse() }, { rules: [RULES[0], { ...RULES[1], max: 2 } as Rule] }]) {
      expect(baselineFileProblem(file, { ...dataset, cases: [first, { ...second, ...change }] })).toContain("has changed since the baseline file was approved");
    }
    for (const older of [{ evaluationVersion: 0 }, { snapshotVersion: 2 }, { cases: file.cases.map(item => ({ ...item, checks: item.checks.map(check => ({ ...check, version: check.version.replace("2", "1") })) })) }]) {
      expect(baselineFileProblem({ ...file, ...older }, dataset)).toContain("graded by another version of Run Phantom");
    }
  });

  test("a result that no longer fits, or proves too little, is not saved", () => {
    const save = (experiment: Experiment, dataset = datasetOf(items)) => () => baselineFileOf(experiment, dataset, revisionOf(items), APPROVED);
    expect(save(graded("base", items, PASSED), datasetOf([items[0], { ...items[1], input: "Changed" }]))).toThrow("The dataset has changed since this baseline was approved");
    expect(save(graded("base", items, PASSED), datasetOf([...items, cases(3)[2]]))).toThrow("The dataset has changed since this baseline was approved");
    // The local gate never lets such a failure excuse another one, so the file must not look as if it could.
    const cut = (result: CaseResult, index: number) => index ? { ...result, snapshot: { ...result.snapshot, complete: false } } : result;
    expect(save(graded("base", items, [["pass", "pass"], ["fail", "pass"]], cut))).toThrow("has no complete evidence");
    expect(save(graded("base", items, [["pass", "pass"], ["pass", "inconclusive"]]))).toThrow("could not be checked");
    expect(save(graded("base", items, PASSED, result => ({ ...result, checks: result.checks.map(check => ({ ...check, evaluatorVersion: "code:1" })) })))).toThrow("graded by another version of Run Phantom");
  });
});

test("the gate decides with the file exactly as with the approved experiment itself", () => {
  const statuses = ["pass", "fail", "inconclusive"] as const, lists = statuses.flatMap(a => statuses.map((b): Status[] => [a, b])), revision = revisionOf(items);
  const approved = lists.filter(list => all(list) !== "inconclusive"), seen = { passes: 0, blocked: 0, noDecision: 0 };
  for (const old of approved) for (const rate of [0, .5, 1]) for (const tags of [[], ["t"]]) {
    const tagged = items.map((item, index) => ({ ...item, tags: index ? [] : ["t"] })), base = graded("base", tagged, [old, PASSED[1]]);
    const file = readBaselineFile(formatBaselineFile(baselineFileOf(base, datasetOf(tagged), revisionOf(tagged), APPROVED))), local = side(base);
    for (const now of lists) for (const second of [["pass", "pass"], ["fail", "pass"]] as Status[][]) for (const passes of [1, 2]) {
      const candidate = side(...Array.from({ length: passes }, (_, index) => graded(`now-${index}`, tagged, [index ? ["pass", "pass"] : now, second], undefined, { gate: { minPassRate: rate, mustPassTags: tags }, ...(passes > 1 ? { batch: { id: "b", pass: index + 1, passes, minPassing: 1 } } : {}) })));
      const [a, b] = [local, baselineSide(file, { ...revision, cases: tagged }, candidate)].map(baseline => gateEvidence(candidate, baseline, measure));
      expect({ ...b, baselineId: null }).toEqual({ ...a, baselineId: null });
      const decided = decideGate(b); expect(decided).toEqual(decideGate(a)); seen[decided.decision]++;
    }
  }
  expect(seen.passes).toBeGreaterThan(20); expect(seen.blocked).toBeGreaterThan(20); expect(seen.noDecision).toBe(0);
});

test("a captured run on both sides proves no change, also when the approval is long gone", () => {
  const old: Status[][] = [["fail", "pass"], ["pass", "pass"]], base = graded("base", items, old), file = baselineFileOf(base, datasetOf(items), revisionOf(items), APPROVED);
  const again = side(graded("again", items, old, (result, index) => index ? result : { ...result, runId: "base-0" }, { gate: { minPassRate: .5, mustPassTags: [] } }));
  const evidence = gateEvidence(again, baselineSide(file, revisionOf(items), again), measure);
  expect(evidence.cases.map(item => item.sameRun)).toEqual([true, false]);
  expect(decideGate(evidence)).toEqual(decideGate(gateEvidence(again, side(base), measure))); expect(decideGate(evidence).decision).toBe("blocked");
});

describe("the file on disk", () => {
  const refusal = (work: Promise<unknown>) => work.then(() => "It worked", (cause: Error) => cause.message);
  async function inFolder(work: (dataset: string, target: string, folder: string) => Promise<void>) {
    const folder = mkdtempSync(path.join(tmpdir(), "rp-baseline-")), dataset = path.join(folder, "support.json");
    try { await work(dataset, baselinePath(dataset), folder); } finally { rmSync(folder, { recursive: true, force: true }); }
  }
  const failing: BaselineFile = save([["pass", "pass"], ["fail", "pass"]]);
  test("stands beside the dataset file, and is required as a whole", () => inFolder(async (dataset, target) => {
    expect([baselinePath("a/support.JSON"), baselinePath("cases")]).toEqual(["a/support.baseline.json", "cases.baseline.json"]);
    expect(await refusal(requireBaseline(dataset, datasetOf(items)))).toContain(`There is no baseline file at ${target}`);
    writeFileSync(target, ""); expect(await refusal(requireBaseline(dataset, datasetOf(items)))).toContain("is not valid JSON");
    writeFileSync(target, formatBaselineFile(save())); expect(await requireBaseline(dataset, datasetOf(items))).toEqual(save());
    expect(await refusal(requireBaseline(dataset, datasetOf([items[0]])))).toContain("removed: case-1");
  }));
  test("is never written over a change made meanwhile, and leaves no other file behind", () => inFolder(async (_, target, folder) => {
    await writeBaseline(target, save(), null);
    expect(await refusal(writeBaseline(target, failing, null))).toContain("changed while this command ran");
    const before = await baselineBytes(target); writeFileSync(target, "someone else");
    expect(await refusal(writeBaseline(target, failing, before))).toContain("changed while this command ran");
    expect(readFileSync(target, "utf8")).toBe("someone else");
    await writeBaseline(target, failing, await baselineBytes(target));
    expect(readFileSync(target, "utf8")).toBe(formatBaselineFile(failing));
    rmSync(target); expect(await refusal(writeBaseline(target, failing, before))).toContain("changed while this command ran");
    expect(readdirSync(folder)).toEqual([]);
  }));
  test.skipIf(process.platform === "win32")("a link is not replaced", () => inFolder(async (_, target, folder) => {
    const real = path.join(folder, "real.json"); writeFileSync(real, "real"); symlinkSync(real, target);
    expect(await refusal(writeBaseline(target, failing, await baselineBytes(target)))).toContain("is a link");
    expect(readFileSync(real, "utf8")).toBe("real");
    rmSync(real); expect(await refusal(writeBaseline(target, failing, await baselineBytes(target)))).toContain("is a link");
  }));
});
