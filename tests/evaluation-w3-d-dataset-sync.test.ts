import { describe, expect, test } from "bun:test";
import type { DatasetCase, DatasetCaseDraft } from "../src/evaluations/protocol";
import { exportDatasetFile, formatDatasetFile, readDatasetFile } from "../src/evaluations/dataset-file";
import { adoptKeys, parseAdoptKeysRequest, parseSyncRequest, planSync, syncResult } from "../src/evaluations/dataset-sync";
import { contains, datasetFile, everyRule, fileCase, readers, savedCase, savedDataset } from "./helpers/evaluation-w3-d";

const keys = (items: Array<{ key: string }>) => items.map(item => item.key);

/** What the service does with a draft (freezeCases): an omitted key or answer keeps the old value. */
function freeze(drafts: DatasetCaseDraft[], prior: readonly DatasetCase[]): DatasetCase[] {
  return drafts.map((draft, index) => {
    const old = prior.find(item => item.id === draft.id), linked = old && draft.sourceRunId && old.sourceRunId === draft.sourceRunId;
    const answer = draft.expectedAnswer ?? old?.expectedAnswer, key = draft.key ?? old?.key;
    return {
      ...savedCase(key), id: draft.id ?? `new-${index}`, name: draft.name, tags: draft.tags ?? [], rules: draft.rules,
      input: draft.input ?? (linked ? old.input : null), sourceRunId: draft.sourceRunId ?? null, sourceSpanId: draft.sourceSpanId ?? null,
      sourceOutput: linked ? old.sourceOutput : null, ...(answer ? { expectedAnswer: answer } : {}),
    };
  });
}

describe("sync plan", () => {
  test("sorts every case into added, changed, removed or unchanged", () => {
    const saved = savedDataset([savedCase("a"), savedCase("b"), savedCase("c")]);
    const plan = planSync(saved, datasetFile([fileCase("a"), fileCase("b", { input: "Changed" }), fileCase("d")]));
    expect(keys(plan.added)).toEqual(["d"]);
    expect(plan.changed).toEqual([{ key: "b", name: "Case b", caseId: "id-b", savedName: "Case b", fields: ["input"] }]);
    expect(plan.removed).toEqual([{ key: "c", name: "Case c", caseId: "id-c" }]);
    expect(plan.unchanged).toBe(1);
    expect(plan.needsRevision).toBe(true);
    expect(plan.cases.map(item => [item.key, item.id])).toEqual([["a", "id-a"], ["b", "id-b"], ["d", undefined]]);
  });
  test("a renamed key is listed as removed and added, and does not inherit the old case", () => {
    const saved = savedDataset([savedCase("refund-twice", { name: "Refund issued twice", input: "Refund 249" }), savedCase("b")]);
    const plan = planSync(saved, datasetFile([fileCase("refund-again", { name: "Refund issued twice", input: "Refund 249" }), fileCase("b")]));
    expect(plan.removed).toEqual([{ key: "refund-twice", name: "Refund issued twice", caseId: "id-refund-twice" }]);
    expect(keys(plan.added)).toEqual(["refund-again"]);
    expect(plan.cases[0]).not.toHaveProperty("id");
    expect(syncResult(plan, null).removed).toEqual(["refund-twice"]);
  });
  test("a dropped case is always listed, however many others stay", () => {
    const all = Array.from({ length: 50 }, (_, index) => `c${index}`);
    for (const dropped of ["c0", "c25", "c49"]) {
      const plan = planSync(savedDataset(all.map(key => savedCase(key))), datasetFile(all.filter(key => key !== dropped).map(key => fileCase(key))));
      expect(keys(plan.removed)).toEqual([dropped]);
      expect(plan.unchanged).toBe(49);
      expect(plan.needsRevision).toBe(true);
    }
  });
  test("rename, retag, new input, new answer or new checks keep the case ID, so a regression stays visible", () => {
    const saved = savedDataset([savedCase("a", { expectedAnswer: "Yes", tags: ["billing"] })]), same = fileCase("a", { expectedAnswer: "Yes", tags: ["billing"] });
    for (const [field, changes] of Object.entries({ name: { name: "Other" }, input: { input: "Other" }, expectedAnswer: { expectedAnswer: "No" }, tags: { tags: [] }, rules: { rules: [contains("other")] } })) {
      const plan = planSync(saved, datasetFile([{ ...same, ...changes }]));
      expect(plan.changed.map(item => [item.caseId, item.fields])).toEqual([["id-a", [field as "name"]]]);
      expect(plan.cases[0].id).toBe("id-a");
    }
  });
  test("swapped names or inputs do not swap cases", () => {
    const saved = savedDataset([savedCase("a"), savedCase("b")]);
    const plan = planSync(saved, datasetFile([fileCase("a", { name: "Case b", input: "Input b" }), fileCase("b", { name: "Case a", input: "Input a" })]));
    expect(plan.changed.map(item => [item.key, item.caseId])).toEqual([["a", "id-a"], ["b", "id-b"]]);
  });

  test("an unchanged file creates no revision", () => {
    const saved = savedDataset([savedCase("a", { tags: ["x", "y"], expectedAnswer: "Yes", rules: everyRule.slice(0, 8) }), savedCase("b", { input: null, rules: everyRule.slice(8, 13) })], { gate: { minPassRate: 1, mustPassTags: ["x"] } });
    const plan = planSync(saved, readDatasetFile(formatDatasetFile(exportDatasetFile(saved, readers)), readers));
    expect(plan).toMatchObject({ added: [], changed: [], removed: [], unchanged: 2, gateChanged: false, nameChanged: false, needsRevision: false });
  });
  test("moving cases, fields or tags around is not a change, and moving checks is", () => {
    const saved = savedDataset([savedCase("a", { tags: ["x", "y"], rules: [{ kind: "jsonPath", path: "p", equals: { a: 1, b: 2 } }, contains("z")] }), savedCase("b")]);
    const moved = fileCase("a", { tags: ["y", "x"], rules: [{ equals: { b: 2, a: 1 }, path: "p", kind: "jsonPath" }, contains("z")] });
    expect(planSync(saved, datasetFile([fileCase("b"), moved])).needsRevision).toBe(false);
    expect(planSync(saved, datasetFile([fileCase("b"), { ...moved, rules: [...moved.rules].reverse() }])).changed[0].fields).toEqual(["rules"]);
  });
  test("text and number, empty and missing, are different", () => {
    const saved = savedDataset([savedCase("a", { input: null, rules: [{ kind: "jsonPath", path: "p", equals: 129 }] })]);
    const file = (changes: object) => datasetFile([{ key: "a", name: "Case a", rules: [{ kind: "jsonPath", path: "p", equals: 129 }], ...changes }]);
    expect(planSync(saved, file({})).needsRevision).toBe(false);
    expect(planSync(saved, file({ input: "" })).changed[0].fields).toEqual(["input"]);
    expect(planSync(saved, file({ rules: [{ kind: "jsonPath", path: "p", equals: "129" }] })).changed[0].fields).toEqual(["rules"]);
  });

  test("applying a plan and syncing again finds nothing left to do", () => {
    const linked = { sourceRunId: "run-1", sourceSpanId: "span-1", sourceOutput: "captured" };
    const saved = savedDataset([savedCase("a", { ...linked, expectedAnswer: "Yes" }), savedCase("b", linked), savedCase("c", { expectedAnswer: "Keep" }), savedCase("d")]);
    const file = datasetFile([
      fileCase("a"),
      { key: "b", name: "Case b", rules: [contains("done")] },
      fileCase("c", { expectedAnswer: "Keep", tags: ["new"] }),
      fileCase("e", { expectedAnswer: "Fresh" }),
    ]);
    const plan = planSync(saved, file);
    expect(plan.changed.map(item => item.fields)).toEqual([["expectedAnswer"], ["input"], ["tags"]]);
    const next = savedDataset(freeze(plan.cases, saved.cases), { version: 7 });
    expect(planSync(next, file)).toMatchObject({ added: [], changed: [], removed: [], unchanged: 4, needsRevision: false });
    expect(next.cases[0].sourceOutput).toBe("captured");
  });
  test("a case the file did not touch is carried over exactly, with its source", () => {
    const untouched = savedCase("a", { tags: ["y", "x"], sourceRunId: "run-1", sourceSpanId: "span-1", expectedAnswer: "Yes", rules: [{ kind: "jsonPath", path: "p", equals: { z: 1, a: 2 } }] });
    const plan = planSync(savedDataset([untouched]), datasetFile([fileCase("a", { tags: ["x", "y"], expectedAnswer: "Yes", rules: [{ kind: "jsonPath", path: "p", equals: { a: 2, z: 1 } }] }), fileCase("b")]));
    expect(JSON.stringify(plan.cases[0])).toBe(JSON.stringify({ id: "id-a", key: "a", name: "Case a", input: "Input a", expectedAnswer: "Yes", sourceRunId: "run-1", sourceSpanId: "span-1", tags: ["y", "x"], rules: untouched.rules }));
  });
  test("the plan cannot change the saved cases", () => {
    const saved = savedDataset([savedCase("a", { tags: ["b", "a"] })]), before = JSON.stringify(saved);
    planSync(saved, datasetFile([fileCase("a", { tags: ["c"] })]));
    expect(JSON.stringify(saved)).toBe(before);
  });

  test("gate and name differences are reported on their own", () => {
    const strict = { minPassRate: 1, mustPassTags: ["billing"] }, saved = savedDataset([savedCase("a")], { gate: strict });
    const plan = (changes: object) => planSync(saved, datasetFile([fileCase("a")], changes));
    expect(plan({ gate: strict }).gateChanged).toBe(false);
    expect(plan({ gate: { ...strict, minPassRate: 0.5 } })).toMatchObject({ gateChanged: true, needsRevision: false });
    expect(plan({ gate: { ...strict, mustPassTags: [] } }).gateChanged).toBe(true);
    expect(plan({}).gateChanged).toBe(true);
    expect(planSync(savedDataset([savedCase("a")]), datasetFile([fileCase("a")])).gateChanged).toBe(false);
    expect(plan({ gate: strict, name: "Other" }).nameChanged).toBe(true);
  });
  test("a dataset that does not exist yet is all added", () => {
    const plan = planSync(null, datasetFile([fileCase("a"), fileCase("b", { expectedAnswer: "Yes" })], { gate: { minPassRate: 1, mustPassTags: [] } }));
    expect(plan).toMatchObject({ datasetId: null, fromVersion: null, removed: [], changed: [], unchanged: 0, gateChanged: true, nameChanged: false, needsRevision: true });
    expect(keys(plan.added)).toEqual(["a", "b"]);
    expect(plan.cases.every(item => !("id" in item))).toBe(true);
    expect(plan.cases[1].expectedAnswer).toBe("Yes");
  });
  test("a stale or unkeyed dataset is refused with 409 and nothing is planned", () => {
    const file = datasetFile([fileCase("a")]), conflict = (message: string) => expect.objectContaining({ status: 409, message: expect.stringContaining(message) });
    const saved = savedDataset([savedCase("a")]);
    expect(planSync(saved, file, 6).unchanged).toBe(1);
    for (const version of [5, 7]) expect(() => planSync(saved, file, version)).toThrow(conflict("changed"));
    expect(() => planSync(null, file, 6)).toThrow(conflict("changed"));
    expect(() => planSync(savedDataset([savedCase("a"), savedCase(undefined)]), file)).toThrow(conflict("keys"));
    expect(() => planSync(savedDataset([savedCase("a")], { key: null }), file)).toThrow(conflict("keys"));
    expect(() => planSync(savedDataset([savedCase("a")], { key: "other" }), file)).toThrow(conflict("different key"));
    expect(() => planSync(savedDataset([savedCase("a"), savedCase("a", { id: "id-2" })]), file)).toThrow(conflict("same key"));
  });
  test("a key that is also an object method is an ordinary key", () => {
    const plan = planSync(savedDataset([savedCase("a")]), datasetFile([fileCase("a"), fileCase("constructor"), fileCase("tostring")]));
    expect(keys(plan.added)).toEqual(["constructor", "tostring"]);
  });
});

describe("sync result", () => {
  const plan = () => planSync(savedDataset([savedCase("a"), savedCase("b")]), datasetFile([fileCase("a", { name: "New" }), fileCase("c")]));
  test("a preview never claims a version or a write", () => {
    expect(syncResult(plan(), null)).toEqual({ datasetId: "dataset-1", fromVersion: 6, toVersion: null, applied: false, added: ["c"], changed: ["a"], removed: ["b"], unchanged: 0, gateChanged: false });
  });
  test("an applied sync reports what was written", () => {
    expect(syncResult(plan(), { datasetId: "dataset-1", version: 7 })).toMatchObject({ toVersion: 7, applied: true });
    const created = planSync(null, datasetFile([fileCase("a")]));
    expect(syncResult(created, null).datasetId).toBeNull();
    expect(syncResult(created, { datasetId: "dataset-9", version: 1 })).toMatchObject({ datasetId: "dataset-9", fromVersion: null, toVersion: 1 });
  });
});

describe("sync and key requests", () => {
  const dataset = datasetFile([fileCase("a")]);
  test("only a literal true applies", () => {
    expect(parseSyncRequest({ dataset }, readers)).toEqual({ dataset });
    expect(parseSyncRequest({ dataset, apply: true, expectedVersion: 6 }, readers)).toEqual({ dataset, apply: true, expectedVersion: 6 });
    for (const apply of [false, "true", 1, null]) expect(() => parseSyncRequest({ dataset, apply }, readers)).toThrow("apply");
    for (const expectedVersion of [0, 1.5, "6", null]) expect(() => parseSyncRequest({ dataset, expectedVersion }, readers)).toThrow("expectedVersion");
    expect(() => parseSyncRequest({ dataset, force: true }, readers)).toThrow("unsupported field");
    expect(() => parseSyncRequest({ apply: true }, readers)).toThrow();
  });
  test("adopting keys changes nothing but the keys", () => {
    expect(parseAdoptKeysRequest({ key: "refunds", expectedVersion: 6 })).toEqual({ key: "refunds", expectedVersion: 6 });
    for (const body of [{ key: "Refunds", expectedVersion: 6 }, { key: "refunds" }, { key: "refunds", expectedVersion: 6, extra: 1 }]) expect(() => parseAdoptKeysRequest(body)).toThrow();
    const cases = [savedCase(undefined, { id: "1", name: "Refund", sourceRunId: "run-1", tags: ["b", "a"], expectedAnswer: "Yes" }), savedCase("refund", { id: "2", name: "Kept" }), savedCase(undefined, { id: "3", name: "Refund", input: null })];
    const saved = savedDataset(cases, { key: null }), drafts = adoptKeys(saved, { key: "refunds", expectedVersion: 6 });
    expect(drafts.map(item => [item.id, item.key])).toEqual([["1", "refund-2"], ["2", "refund"], ["3", "refund-3"]]);
    const next = savedDataset(freeze(drafts, cases), { version: 7 });
    expect(planSync(next, exportDatasetFile(next, readers)).needsRevision).toBe(false);
    expect(next.cases.map(({ key: _key, sourceOutput: _output, ...rest }) => rest)).toEqual(cases.map(({ key: _key, sourceOutput: _output, ...rest }) => rest));
  });
  test("keys are adopted once and only on the reviewed version", () => {
    const conflict = expect.objectContaining({ status: 409 });
    expect(() => adoptKeys(savedDataset([savedCase("a")]), { key: "refunds", expectedVersion: 6 })).toThrow(conflict);
    expect(() => adoptKeys(savedDataset([savedCase("a")], { key: null }), { key: "refunds", expectedVersion: 5 })).toThrow(conflict);
  });
});
