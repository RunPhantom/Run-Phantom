import { describe, expect, test } from "bun:test";
import { isSame, revisionChanges } from "../src/evaluations/revision-changes";
import type { DatasetCase, DatasetRevision } from "../src/evaluations/protocol";
import { daemon, says, sql } from "./helpers/evaluation-w3-c-daemon";
import { caseResult } from "./helpers/evaluation-w3-c";

const item = (id: string, extra: Partial<DatasetCase> = {}): DatasetCase => ({ ...caseResult(id, "pass").case, ...extra });
describe("what changed between two revisions", () => {
  test("cases match by ID, and every field that counts is named", () => {
    const before = [item("a"), item("b"), item("c"), item("d")];
    const after = [item("a", { name: "Renamed", tags: ["x"] }), item("c", { input: "other", rules: [says("yes")], expectedAnswer: "yes" }), item("d"), item("e")];
    const changes = revisionChanges(before, after);
    expect([changes.added.map(entry => entry.id), changes.removed.map(entry => entry.id), changes.unchanged, changes.reordered]).toEqual([["e"], ["b"], 1, false]);
    expect(changes.changed.map(({ before: { id }, fields }) => [id, fields])).toEqual([["a", ["name", "tags"]], ["c", ["input", "expectedAnswer", "rules"]]]);
  });
  test("property order, tag order and an empty answer are no change, and a new order of cases is one", () => {
    const rule = { kind: "budget", metric: "totalTokens", max: 5 } as const, turned = { max: 5, metric: "totalTokens", kind: "budget" } as const;
    expect(isSame(revisionChanges([item("a", { rules: [rule], tags: ["x", "y"] })], [item("a", { rules: [turned], tags: ["y", "x"] })]))).toBe(true);
    const moved = revisionChanges([item("a"), item("b")], [item("b"), item("a")]);
    expect(moved).toMatchObject({ unchanged: 2, reordered: true }); expect(isSame(moved)).toBe(false);
    expect(revisionChanges([item("a"), item("b")], [item("b"), item("c")]).reordered).toBe(false);
  });
});

const app = daemon();
const restore = (revision: DatasetRevision, body: object) => app.api(`/datasets/${revision.datasetId}/restore`, body);
const names = (revision: DatasetRevision) => revision.cases.map(entry => entry.name);
describe("bringing an older revision back", () => {
  test("a deleted case comes back with its frozen source, and later work stays", async () => {
    app.run("source", "Answer");
    const first = app.dataset([{ name: "Kept" }, { name: "Lost", sourceRunId: "source" }]), lost = first.cases[1];
    const second = app.edit(first, cases => [{ ...cases[0], name: "Kept and renamed" }]);
    sql().query("DELETE FROM spans WHERE run_id='source'").run(); sql().query("DELETE FROM runs WHERE id='source'").run();
    const { status, body } = await restore(first, { version: first.version, expectedVersion: second.version, caseIds: [lost.id] });
    expect([status, body.version, names(body)]).toEqual([201, 4, ["Kept and renamed", "Lost"]]);
    expect(body.cases[1]).toEqual(lost);
    expect((await app.api(`/datasets/${first.datasetId}?version=3`)).body.cases).toHaveLength(1);
  });
  test("a changed case goes back in place, and the whole revision has the hash it had", async () => {
    const first = app.dataset([{}, {}, {}]), second = app.edit(first, cases => [cases[0], { ...cases[1], rules: [says("Wrong")] }, { name: "New", input: "New?", rules: [says("x")] }]);
    const one = (await restore(first, { version: 2, expectedVersion: 3, caseIds: [first.cases[1].id] })).body as DatasetRevision;
    expect(names(one)).toEqual(["Case 1", "Case 2", "New"]); expect(one.cases[1]).toEqual(first.cases[1]);
    const all = (await restore(first, { version: 2, expectedVersion: 4 })).body as DatasetRevision;
    expect([all.version, all.hash]).toEqual([5, first.hash]);
    expect(second.version).toBe(3);
  });
  test("an outdated page, an unknown case, a full dataset and a restore that changes nothing are refused", async () => {
    const first = app.dataset([{}, {}]), second = app.edit(first, cases => cases.slice(0, 1));
    expect((await restore(first, { version: 1, expectedVersion: 2 })).status).toBe(409);
    expect((await restore(first, { version: 2, expectedVersion: 3, caseIds: ["nobody"] })).status).toBe(404);
    expect((await restore(first, { version: 2, expectedVersion: 3, caseIds: [first.cases[0].id] })).body.error).toContain("already has these cases");
    for (const body of [{ version: 3, expectedVersion: 3 }, { version: 2, expectedVersion: 3, caseIds: [] }, { version: 2, expectedVersion: 3, extra: 1 }]) expect((await restore(first, body)).status).toBe(400);
    const full = app.edit(second, cases => [...cases, ...Array.from({ length: 49 }, (_, index) => ({ name: `N${index}`, input: "Question", rules: [says("a")] }))]);
    expect((await restore(first, { version: 2, expectedVersion: full.version, caseIds: [first.cases[1].id] })).body.error).toContain("holds 50 cases");
    expect((await app.api(`/datasets/${first.datasetId}`)).body.version).toBe(full.version);
  });
  test("a key stays with the case that has it now", async () => {
    const first = app.dataset([{ name: "One" }, { name: "Two" }]), id = first.datasetId;
    sql().query("UPDATE evaluation_datasets SET dataset_key='shop' WHERE id=?").run(id);
    const keyed = app.service.updateDataset(id, { expectedVersion: 2, cases: first.cases.map(({ id: caseId, name, input }, index) => ({ id: caseId, name, input: input!, rules: [says("Answer")], key: `k${index}` })) });
    const later = app.service.updateDataset(id, { expectedVersion: 3, cases: [{ id: first.cases[0].id, name: "One", input: "Question", rules: [says("Answer")] }, { name: "Newcomer", input: "Q", rules: [says("Answer")], key: "k1" }] });
    expect(keyed.cases.map(entry => entry.key)).toEqual(["k0", "k1"]);
    const back = (await restore(first, { version: 3, expectedVersion: later.version, caseIds: [first.cases[1].id] })).body as DatasetRevision;
    const keys = back.cases.map(entry => entry.key); expect(keys.slice(0, 2)).toEqual(["k0", "k1"]); expect(new Set(keys).size).toBe(3);
    const old = (await restore(first, { version: 2, expectedVersion: back.version })).body as DatasetRevision;
    expect(old.cases.map(entry => entry.key)).toEqual([keys[0], keys[2]]);
  });
});
