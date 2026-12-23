import { describe, expect, test } from "bun:test";
import { loadSnapshot } from "../src/evaluations/loader";
import type { DatasetRevision } from "../src/evaluations/protocol";
import { pendingCase } from "../src/evaluations/service";
import { daemon, says } from "./helpers/evaluation-w3-c-daemon";

const app = daemon();
const { run, dataset, edit, grade, regrade, api, approve, command } = app;
const read = async () => (await api("/overview")).body[0];
const release = async (id: string) => (await api(`/experiments/${id}/release?baseline=approved`)).body;
const OUTDATED = /dataset has changed since this experiment/i;

/** An approved baseline and a later full run that passes the first revision. */
async function passed() {
  run("a"); run("b");
  const first = dataset([{}, {}]), before = await grade(first, ["a", "a"], "before"); await approve(before);
  return { first, before, after: await grade(first, ["b", "b"], "after") };
}
const refuse = (revision: DatasetRevision) => edit(revision, cases => cases.map((item, index) => index ? item : { ...item, rules: [...item.rules, says("Refund")] }));

describe("a result from before the dataset changed", () => {
  test("shows no gate decision in the overview, the comparison, the report or the command", async () => {
    const { first, after } = await passed();
    expect(await read()).toMatchObject({ latestExperimentId: after.id, gate: "passes", outdated: false });
    refuse(first);
    expect(await read()).toMatchObject({ latestExperimentId: after.id, gate: "noDecision", outdated: true, summary: expect.stringMatching(OUTDATED) });
    expect((await release(after.id)).evidence.problems).toEqual(["outdated"]);
    const { gate } = (await api(`/experiments/${after.id}/report?baseline=approved`)).body;
    expect(gate).toEqual({ pass: false, decision: "noDecision", reasons: [expect.stringMatching(OUTDATED)] });
    for (const format of ["json", "junit", "markdown"]) {
      const { code, stdout } = await command(after.id, "--baseline", "approved", "--format", format);
      expect([format, code]).toEqual([format, 2]);
      expect(stdout).toMatch(OUTDATED);
    }
  });

  test("keeps the report of the experiment itself and of two named experiments", async () => {
    const { first, before, after } = await passed(), report = async () => [await api(`/experiments/${after.id}/report`), await api(`/experiments/${after.id}/report?baseline=${before.id}`)];
    const frozen = await report(); expect(frozen.map(item => item.body.gate.pass)).toEqual([true, true]);
    refuse(first);
    expect(await report()).toEqual(frozen);
    expect((await api(`/experiments/${after.id}/release`)).body).toMatchObject({ outdated: true, evidence: { problems: [] } });
  });

  test("is replaced by its regrade, which every place then judges alike", async () => {
    const { first, before, after } = await passed(), second = refuse(first), next = await regrade(after.id, second.version);
    expect(await read()).toMatchObject({ latestExperimentId: next.id, gate: "noDecision", waitingFor: "needsRegrade", outdated: false, latest: { pass: 1, fail: 1, inconclusive: 0, total: 2 } });
    await regrade(before.id, second.version);
    // The baseline fails the new check as well, so only the pass rate blocks.
    expect(await read()).toMatchObject({ latestExperimentId: next.id, gate: "blocked", outdated: false });
    expect((await command(next.id, "--baseline", "approved")).code).toBe(1);
    expect((await command(after.id, "--baseline", "approved")).code).toBe(2);
  });

  test("a new full run is newer than the regrade of an older one", async () => {
    const { first, after } = await passed(), second = refuse(first);
    await regrade(after.id, second.version);
    const fresh = await grade(second, ["b", "b"], "fresh");
    expect(await read()).toMatchObject({ latestExperimentId: fresh.id });
  });

  test("a new or removed case, another input, expected answer or tag is a change, and another name or order is not", async () => {
    const { first } = await passed();
    let revision = first;
    const change = async (edited: Parameters<typeof edit>[1]) => { revision = edit(revision, edited); return (await read()).outdated; };
    expect(await change(cases => cases.map(item => ({ ...item, name: `${item.name} renamed` })))).toBe(false);
    expect(await change(cases => [...cases].reverse())).toBe(false);
    expect((await read()).gate).toBe("passes");
    expect(await change(cases => cases.map(item => ({ ...item, tags: ["money"] })))).toBe(true);
    expect(await change(cases => cases.map(item => ({ ...item, tags: [] })))).toBe(false);
    expect(await change(cases => cases.map(item => ({ ...item, expectedAnswer: "Answer" })))).toBe(true);
    expect(await change(cases => cases.map(item => ({ ...item, expectedAnswer: "" })))).toBe(false);
    expect(await change(cases => [...cases, { name: "Added", input: "Question", rules: [says("Answer")] }])).toBe(true);
    expect(await change(cases => cases.slice(0, 2))).toBe(false);
    expect(await change(cases => cases.slice(0, 1))).toBe(true);
  });

  test("an approved baseline that is the latest result says that it is out of date", async () => {
    run("a"); const first = dataset([{}]), before = await grade(first, ["a"]); await approve(before);
    expect(await read()).toMatchObject({ gate: null, outdated: false });
    refuse(first);
    expect(await read()).toMatchObject({ latestExperimentId: before.id, gate: null, outdated: true });
    // A regrade of the baseline stands for the baseline. It is no result of a new version.
    await regrade(before.id, 3);
    expect(await read()).toMatchObject({ latestExperimentId: before.id, gate: null, outdated: true });
  });

  test("a regrade of a batch counts once every pass of it is there", async () => {
    run("a"); run("b"); run("c"); const first = dataset([{}]), before = await grade(first, ["a"]); await approve(before);
    const queued = ["b", "c"].map((id, index) => app.service.enqueue({ name: `Run ${index + 1}`, revision: first, results: first.cases.map(item => pendingCase(item, id, loadSnapshot(id))), origin: { batch: { id: "two", pass: index + 1, passes: 2, minPassing: 2 } } }));
    await Promise.all(queued.map(item => item.finished));
    expect(await read()).toMatchObject({ gate: "passes", latest: { pass: 1, total: 1 } });
    const second = refuse(first), next = await regrade(queued[0].experiment.id, second.version);
    await Bun.sleep(50);
    const row = await read();
    expect(app.service.getExperiment(row.latestExperimentId).batch!.id).toBe(next.batch!.id);
    expect(row).toMatchObject({ outdated: false, latest: { pass: 0, fail: 1, total: 1 } });
  });

  test("a regraded baseline never stands in for the newest result", async () => {
    run("a"); const first = dataset([{}]), original = await grade(first, ["a"], "A"), second = refuse(first), approved = await regrade(original.id, second.version, { name: "R1" });
    expect((await approve(approved, { acceptFailures: true })).status).toBe(201);
    expect(await read()).toMatchObject({ latestExperimentId: approved.id, gate: null, outdated: false });
    const third = edit(second, cases => cases.map(item => ({ ...item, tags: ["money"] })));
    // The approved result was the newest one, so it is what is out of date.
    expect(await read()).toMatchObject({ latestExperimentId: approved.id, gate: null, outdated: true });
    const candidate = await regrade(original.id, third.version, { name: "C" });
    expect(await read()).toMatchObject({ latestExperimentId: candidate.id, waitingFor: "needsRegrade" });
    await regrade(approved.id, third.version, { name: "R2" });
    expect(await read()).toMatchObject({ latestExperimentId: candidate.id, waitingFor: null });
    // The former baseline and its regrade grade the same runs, so neither replaces the new one.
    expect((await approve(candidate, { acceptFailures: true })).status).toBe(201);
    expect(await read()).toMatchObject({ latestExperimentId: candidate.id, baselineId: candidate.id, gate: null });
  });

  test("a clock that was set back does not lose the regrade of a regrade", async () => {
    const { first, after } = await passed(), second = refuse(first), next = await regrade(after.id, second.version, { name: "one" });
    const third = edit(second, cases => cases.map(item => ({ ...item, tags: ["money"] }))), now = Date.now;
    try { Date.now = () => now() - 3_600_000; const last = await regrade(next.id, third.version, { name: "two" }); expect(await read()).toMatchObject({ latestExperimentId: last.id, outdated: false }); }
    finally { Date.now = now; }
  });
});
