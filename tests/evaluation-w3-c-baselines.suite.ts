import { describe, expect, test } from "bun:test";
import { runInTransaction } from "../src/db";
import { adoptDatasetKeys } from "../src/evaluations/dataset-file-store";
import { decideGate } from "../src/evaluations/gate";
import { EVALUATION_LIMITS as L, type Experiment, type GatePolicy } from "../src/evaluations/protocol";
import { loadSnapshot } from "../src/evaluations/loader";
import { pendingCase } from "../src/evaluations/service";
import { daemon, judge, says, sql } from "./helpers/evaluation-w3-c-daemon";

const app = daemon();
const { run, dataset, edit, grade, regrade, api, approve } = app;
const release = async (id: string, baseline?: string) => (await api(`/experiments/${id}/release${baseline ? `?baseline=${baseline}` : ""}`)).body;

describe("approving a baseline", () => {
  test("keeps one current approval and the history of the others", async () => {
    run("a"); const first = dataset([{}]), one = await grade(first, ["a"], "1.2"), two = await grade(first, ["a"], "1.3");
    expect(await approve(one, { note: "Checked by hand" })).toMatchObject({ status: 201, body: { experimentId: one.id, version: 2, hash: first.hash, note: "Checked by hand", knownFailures: 0, endedAt: null } });
    await approve(two);
    const { body } = await api(`/datasets/${first.datasetId}/baselines`);
    expect(body.map((item: { experimentId: string; endedAt: number | null }) => [item.experimentId, item.endedAt === null])).toEqual([[two.id, true], [one.id, false]]);
    expect((await api(`/datasets/${first.datasetId}/baselines/current`, undefined, "DELETE")).status).toBe(204);
    expect((await api(`/datasets/${first.datasetId}/baselines/current`, undefined, "DELETE")).status).toBe(404);
    expect((await api(`/datasets/${first.datasetId}/baselines`)).body).toHaveLength(2);
  });
  test("known failures are named and need a clear yes, and still block", async () => {
    run("a"); run("b", "Refused"); run("c"); run("d", "Refused"); const first = dataset([{}, { name: "Cancel an order" }]), before = await grade(first, ["a", "b"]);
    expect(await approve(before)).toMatchObject({ status: 409, body: { code: "knownFailures", cases: ["Cancel an order"] } });
    expect(await approve(before, { acceptFailures: true })).toMatchObject({ status: 201, body: { knownFailures: 1 } });
    const after = await grade(first, ["c", "d"]);
    expect(decideGate((await release(after.id, "approved")).evidence)).toMatchObject({ decision: "blocked", counts: { stillFailing: 1, regressions: 0 } });
  });
  test("partial, unknown, repeated and prompt results are refused, and so is another revision", async () => {
    run("a"); run("b", "Answer", { input: "Something else" }); const first = dataset([{}, {}]);
    expect((await approve(await grade(first, ["a"], "Partial", { allowMissing: true }))).body.error).toContain("without a result");
    expect((await approve(await grade(first, ["a", "b"]))).body.error).toContain("could not be checked: Case 2");
    const results = () => first.cases.map(item => pendingCase(item, "a", loadSnapshot("a")));
    const queued = [{ batch: { id: "b", pass: 1, passes: 2, minPassing: 1 } }, { batch: { id: "b", pass: 2, passes: 2, minPassing: 1 } }, { origin: "promptRun" as const }].map(origin => app.service.enqueue({ name: "Q", revision: first, results: results(), origin }));
    await Promise.all(queued.map(item => item.finished));
    expect((await approve(queued[0].experiment)).body.error).toContain("more than once");
    expect((await approve(queued[2].experiment)).body.error).toContain("prompt run");
    const single = app.service.enqueue({ name: "One", revision: first, results: results(), origin: { batch: { id: "s", pass: 1, passes: 1, minPassing: 1 } } }); await single.finished;
    expect((await approve(single.experiment)).status).toBe(201);
    const full = await grade(first, ["a", "a"]); edit(first, cases => cases.slice(0, 1));
    expect((await approve(full, { version: 3 })).status).toBe(409);
    expect((await approve({ ...full, datasetId: dataset([{}]).datasetId })).status).toBe(409);
  });
  test("the approved experiment stays when 200 newer ones arrive", async () => {
    run("a"); const first = dataset([{}]), before = await grade(first, ["a"]); await approve(before);
    runInTransaction(() => { for (let index = 1; index < L.MAX_EXPERIMENTS; index++) {
      const value = { ...before, id: `e${index}`, createdAt: before.createdAt + index }, { results: _, ...summary } = value;
      sql().query("INSERT INTO evaluation_experiments VALUES(?,'completed','t',1,?,?,?,1)").run(value.id, JSON.stringify(value), JSON.stringify(summary), value.createdAt);
    } });
    for (let index = 0; index < 3; index++) await grade(first, ["a"]);
    expect(app.service.getExperiment(before.id).id).toBe(before.id);
    expect(() => app.service.getExperiment("e1")).toThrow("not found");
  });
});

describe("a report of runs that got more steps later", () => {
  test("says so in every format and keeps the result, with and without a baseline", async () => {
    run("old"); run("grown"); const first = dataset([{}]), before = await grade(first, ["old"]), after = await grade(first, ["grown"]);
    const formats = [["--format", "json"], ["--format", "markdown"], ["--format", "junit"], ["--format", "markdown", "--baseline", before.id]];
    for (const format of formats) expect((await app.command(after.id, ...format)).stdout, format.join(" ")).not.toContain("changed since");
    sql().run("INSERT INTO spans(id,run_id,name,span_type,status,start_time_ms,end_time_ms,attributes) VALUES('late','grown','issue_refund','TOOL_CALL','ERROR',1,2,'{}')");
    expect((await api(`/experiments/${after.id}/report`)).body).toMatchObject({ changedRuns: ["grown"], summary: { pass: 1 } });
    for (const format of formats.slice(1)) expect(await app.command(after.id, ...format), format.join(" ")).toMatchObject({ code: 0, stdout: expect.stringContaining("The trace of 1 run has changed since this was graded.") });
  });
});

describe("baseline=approved", () => {
  test("says what is missing and never starts work", async () => {
    run("a"); run("b", "Refused"); const first = dataset([{}]), before = await grade(first, ["a"]), after = await grade(first, ["b"]);
    const compare = (id: string) => api(`/compare?baseline=approved&candidate=${id}`);
    expect(await compare(after.id)).toMatchObject({ status: 409, body: { code: "noBaseline" } });
    await approve(before);
    expect((await compare(after.id)).body).toMatchObject({ baselineId: before.id, summary: { regressions: 1 } });
    expect((await compare(before.id)).body.error).toContain("is the approved baseline");
    const second = edit(first, cases => cases.map(item => ({ ...item, name: "Renamed" }))), later = await grade(second, ["b"]);
    const count = () => (sql().query("SELECT count(*) n FROM evaluation_experiments").get() as { n: number }).n, had = count();
    expect(await compare(later.id)).toMatchObject({ status: 409, body: { code: "needsRegrade" } });
    expect((await api(`/experiments/${later.id}/report?baseline=approved`)).body.code).toBe("needsRegrade");
    expect(count()).toBe(had);
    const graded = await regrade(before.id, second.version);
    expect((await compare(later.id)).body.baselineId).toBe(graded.id);
    expect((await api(`/experiments/${later.id}/report?baseline=approved`)).body.gate).toMatchObject({ pass: false, decision: "blocked" });
    expect(await compare(after.id)).toMatchObject({ status: 200, body: { baselineId: before.id } });
  });
  test("taking back an added run counts at once, also while the baseline is graded again", async () => {
    run("k"); run("n1"); run("bad", "Refused"); run("next-k"); run("next-n1"); run("next-n2", "Refused");
    const first = dataset([{}]), before = await grade(first, ["k"]); await approve(before);
    await api(`/datasets/${first.datasetId}/gate`, { minPassRate: .3, mustPassTags: [] }, "PUT");
    const second = edit(first, cases => [...cases, ...["N1", "N2"].map(name => ({ name, input: "Question", rules: [says("Answer")] }))]), [, n1, n2] = second.cases;
    const after = await grade(second, ["next-k", "next-n1", "next-n2"]), decision = async () => decideGate((await release(after.id, "approved")).evidence).decision;
    const add = (...assignments: Array<[string, string]>) => regrade(before.id, second.version, { allowMissing: true, acceptFailures: true, ...(assignments.length ? { assignments: assignments.map(([caseId, runId]) => ({ caseId, runId })) } : {}) });
    const none = await add(), one = await add([n1.id, "n1"]); expect(await decision()).toBe("blocked");
    const two = await add([n1.id, "n1"], [n2.id, "bad"]); expect(await decision()).toBe("passes");
    const back = await add([n1.id, "n1"]); expect(back.id).not.toBe(one.id); expect(await decision()).toBe("blocked");
    expect((await add([n1.id, "n1"])).id).toBe(back.id);
    await add([n1.id, "n1"], [n2.id, "bad"]); expect(await decision()).toBe("passes");
    const last = await add(); expect([none.id, one.id, two.id]).not.toContain(last.id); expect(await decision()).toBe("blocked");
    // Until the newest one is finished, an older one must not answer for it.
    await add([n1.id, "n1"], [n2.id, "bad"]); expect(await decision()).toBe("passes"); const running = await add();
    const row = sql().query("SELECT summary FROM evaluation_experiments WHERE id=?").get(running.id) as { summary: string };
    sql().query("UPDATE evaluation_experiments SET summary=? WHERE id=?").run(JSON.stringify({ ...JSON.parse(row.summary), status: "running" }), running.id);
    expect((await release(after.id, "approved")).waiting).toMatchObject({ code: "regrading" });
    expect(await api(`/compare?baseline=approved&candidate=${after.id}`)).toMatchObject({ status: 409, body: { code: "regrading" } });
    expect(await app.command(after.id, "--baseline", "approved")).toMatchObject({ code: 2, stderr: expect.stringContaining("graded again") });
  }, 30_000);
  test("a regrade that stopped, or that a clock put in the past, never lets an older one speak", async () => {
    run("k"); run("bad", "Refused"); run("next-k"); run("next-n", "Refused");
    const first = dataset([{}]), before = await grade(first, ["k"]); await approve(before);
    await api(`/datasets/${first.datasetId}/gate`, { minPassRate: .3, mustPassTags: [] }, "PUT");
    const second = edit(first, cases => [...cases, { name: "N", input: "Question", rules: [says("Answer")] }]), after = await grade(second, ["next-k", "next-n"]);
    const view = async () => { const { evidence, waiting } = await release(after.id, "approved"); return waiting?.code ?? decideGate(evidence).decision; };
    const add = (withRun: boolean) => regrade(before.id, second.version, { allowMissing: true, acceptFailures: true, ...(withRun ? { assignments: [{ caseId: second.cases[1].id, runId: "bad" }] } : {}) });
    const change = (id: string, patch: object) => { const row = sql().query("SELECT summary FROM evaluation_experiments WHERE id=?").get(id) as { summary: string }; sql().query("UPDATE evaluation_experiments SET summary=? WHERE id=?").run(JSON.stringify({ ...JSON.parse(row.summary), ...patch }), id); };
    for (const stopped of [{ status: "cancelled" }, { error: "Interrupted by daemon restart" }]) {
      const accepted = await add(true); expect(await view()).toBe("passes");
      const withdrawn = await add(false); expect(await view()).toBe("blocked");
      change(withdrawn.id, stopped); expect(await view()).toBe("needsRegrade");
      expect((await app.command(after.id, "--baseline", "approved")).code).toBe(2);
      // Asking again starts a new one instead of handing out one of these.
      const again = await add(false); expect([accepted.id, withdrawn.id]).not.toContain(again.id); expect(await view()).toBe("blocked");
    }
    const accepted = await add(true); expect(await view()).toBe("passes");
    sql().query("UPDATE evaluation_experiments SET created_at=created_at+60000,summary=json_set(summary,'$.createdAt',created_at+60000) WHERE id=?").run(accepted.id);
    await add(false); expect(await view()).toBe("blocked");
  }, 30_000);
  test("a judge is never asked without permission, and an older result has to catch up", async () => {
    run("a"); const first = dataset([{}]), old = await grade(first, ["a"]), before = await grade(first, ["a"]); await approve(before);
    const second = edit(first, cases => cases.map(item => ({ ...item, rules: [says("Answer"), judge] })));
    sql().query("UPDATE evaluation_experiments SET data=json_set(data,'$.datasetVersion',3,'$.datasetHash',?),summary=json_set(summary,'$.datasetVersion',3,'$.datasetHash',?) WHERE id=?").run(second.hash, second.hash, old.id);
    expect((await api(`/compare?baseline=approved&candidate=${old.id}`)).body).toMatchObject({ code: "needsConsent", error: expect.stringContaining("1 model judge call") });
    const third = edit(second, cases => cases.map(item => ({ ...item, rules: [says("Answer")] }))), newest = await grade(third, ["a"]); await approve(newest);
    expect((await api(`/compare?baseline=approved&candidate=${before.id}`)).body.code).toBe("candidateOutdated");
  });
  test("a summary for the list resolves the approved baseline too", async () => {
    run("a"); run("b", "Refused"); const first = dataset([{}]), before = await grade(first, ["a"]), after = await grade(first, ["b"]);
    const pairs = { pairs: [{ baseline: "approved", candidate: after.id }] };
    expect((await api("/compare-summaries", pairs)).body).toEqual([null]);
    await approve(before);
    expect((await api("/compare-summaries", pairs)).body).toEqual([{ regressions: 1, improvements: 0, unchanged: 0, inconclusive: 0 }]);
  });
  test("ending a dataset ends its baseline and keeps the experiments", async () => {
    run("a"); const first = dataset([{}]), before = await grade(first, ["a"]); await approve(before);
    expect((await api(`/datasets/${first.datasetId}`, undefined, "DELETE")).status).toBe(204);
    expect((await api(`/datasets/${first.datasetId}/baselines`)).status).toBe(404);
    expect(app.service.getExperiment(before.id).id).toBe(before.id);
  });
});

describe("false passes", () => {
  test.each([["name", { name: "Renamed" }], ["tags", { tags: ["other"] }], ["input", { input: "Another question" }]] as const)("changing the %s of a regressed case still blocks", async (_field, change) => {
    run("a"); run("b", "Refused", { input: "input" in change ? change.input : "Question" }); const first = dataset([{}]), before = await grade(first, ["a"]); await approve(before);
    const second = edit(first, cases => cases.map(item => ({ ...item, ...change, tags: "tags" in change ? [...change.tags] : [] }))), after = await grade(second, ["b"]);
    await regrade(before.id, second.version);
    const { evidence } = await release(after.id, "approved"), result = decideGate(evidence);
    expect(result.decision).toBe("blocked"); expect(result.counts.newCases).toBe(0);
    expect((await app.command(after.id, "--baseline", "approved")).code).toBe(1);
  }, 20_000);
  test("deleting a regressed case names it beside the gate, in the report and in the command", async () => {
    run("a"); const first = dataset([{ name: "Kept" }, { name: "Refund twice" }]), before = await grade(first, ["a", "a"]); await approve(before);
    run("b"); const second = edit(first, cases => cases.slice(0, 1)), after = await grade(second, ["b"]); await regrade(before.id, second.version);
    expect(decideGate((await release(after.id, "approved")).evidence)).toMatchObject({ decision: "passes", removedCases: ["Refund twice"] });
    expect((await api(`/experiments/${after.id}/report?baseline=approved`)).body.evidence.removedCases).toEqual(["Refund twice"]);
    const result = await app.command(after.id, "--baseline", "approved");
    expect(result.code).toBe(0); expect(result.stdout).toContain("Refund twice"); expect(result.stderr).toContain("1 case was removed since the baseline: \"Refund twice\"");
    expect((await app.command(after.id, "--baseline", "approved", "--format", "junit")).stdout).toContain("Refund twice");
    expect((await app.command(after.id, "--baseline", "approved", "--format", "markdown")).stdout).toContain("1 case was removed since the baseline.");
  }, 20_000);
  test("a run is not evidence against itself", async () => {
    run("a"); const first = dataset([{}]), before = await grade(first, ["a"]), after = await grade(first, ["a"]);
    expect(decideGate((await release(after.id, before.id)).evidence)).toMatchObject({ decision: "blocked", counts: { notCompared: 1 } });
    expect((await api(`/compare?baseline=${before.id}&candidate=${after.id}`)).body.summary).toEqual({ regressions: 0, improvements: 0, unchanged: 0, inconclusive: 1 });
    expect((await app.command(after.id, "--baseline", before.id)).code).toBe(1);
  }, 20_000);
  test("a run on both sides blocks in every format of the command, with and without a limit", async () => {
    for (const id of ["a", "b", "c", "e", "f"]) run(id);
    const first = dataset([{}, {}, {}]), before = await grade(first, ["a", "b", "c"]), after = await grade(first, ["a", "e", "f"]), page = decideGate((await release(after.id, before.id)).evidence);
    expect(page).toMatchObject({ decision: "blocked", counts: { notCompared: 1, stillPassing: 2 } });
    for (const format of ["json", "junit", "markdown"]) for (const limit of [[], ["--max-token-increase", "100"]]) {
      const { code, stderr } = await app.command(after.id, "--baseline", before.id, "--format", format, ...limit);
      expect({ format, limit, code, stderr }).toEqual({ format, limit, code: page.exitCode, stderr: "Evaluation gate failed. See the report for details.\n" });
    }
    const markdown = await fetch(`${app.base}/api/evaluations/experiments/${after.id}/report?baseline=${before.id}&format=markdown`);
    expect(markdown.status).toBe(200); expect(await markdown.text()).toContain("**FAIL**");
  }, 30_000);
  test("a case that says why it has no run gets the same answer from the page and the command", async () => {
    run("a"); const first = dataset([{}, {}]), detail = "The agent replied, but no trace with the ID of this call arrived.";
    const { experiment, finished } = app.service.enqueue({ name: "Agent run", revision: first, results: [pendingCase(first.cases[0], "a", loadSnapshot("a"))], missing: [{ caseId: first.cases[1].id, caseName: "Case 2", reason: "noRun", detail }],
      origin: { batch: { id: "one", pass: 1, passes: 1, minPassing: 1 } } });
    await finished;
    const page = decideGate((await release(experiment.id)).evidence); expect(page).toMatchObject({ decision: "blocked", exitCode: 1 });
    for (const format of ["json", "junit", "markdown"]) expect({ format, code: (await app.command(experiment.id, "--format", format)).code }).toEqual({ format, code: page.exitCode });
    expect((await app.command(experiment.id)).stdout).toContain(detail);
  }, 20_000);
  test("changing the gate later leaves old reports identical", async () => {
    run("a"); run("b", "Refused"); run("c"); run("d", "Refused"); const first = dataset([{}, {}]);
    await api(`/datasets/${first.datasetId}/gate`, { minPassRate: 1, mustPassTags: [] }, "PUT");
    const before = await grade(first, ["a", "b"]), after = await grade(first, ["c", "d"]), read = async () => JSON.stringify((await api(`/experiments/${after.id}/report?baseline=${before.id}`)).body), had = await read();
    expect(JSON.parse(had).gate.decision).toBe("blocked");
    await api(`/datasets/${first.datasetId}/gate`, { minPassRate: 0, mustPassTags: [] }, "PUT");
    expect(await read()).toBe(had);
    await api(`/datasets/${first.datasetId}/gate`, undefined, "DELETE");
    expect(await read()).toBe(had); expect((await api(`/datasets/${first.datasetId}/gate`)).body).toEqual({ gate: null });
  });
  test("a gate that nobody can read is refused", async () => {
    const { datasetId } = dataset([{}]);
    for (const gate of [{ minPassRate: 2, mustPassTags: [] }, { minPassRate: 1 }, { minPassRate: 1, mustPassTags: [""] }, { minPassRate: 1, mustPassTags: [], other: 1 }, []]) expect((await api(`/datasets/${datasetId}/gate`, gate, "PUT")).status).toBe(400);
  });
});

test("the page and the command give the same answer to the same 20 questions", async () => {
  run("p1"); run("p2"); run("f1", "Refused"); run("f2", "Refused"); run("x1", "Answer", { input: "Else" });
  const letters: Record<string, string[]> = { p: ["p1", "p2"], f: ["f1", "f2"], i: ["x1", "x1"] }, tagged = dataset([{ tags: ["safety"] }, {}]), id = tagged.datasetId;
  const make = (statuses: string, side: 0 | 1, gate: GatePolicy | null, extra: object = {}) => { sql().query("UPDATE evaluation_datasets SET gate=? WHERE id=?").run(gate && JSON.stringify(gate), id); return grade(tagged, [...statuses].map(letter => letters[letter]?.[side]), statuses, extra); };
  const gate = (minPassRate: number, ...mustPassTags: string[]): GatePolicy => ({ minPassRate, mustPassTags }), missing = { allowMissing: true };
  const patch = (item: Experiment, change: string) => { sql().query(`UPDATE evaluation_experiments SET data=json_set(data,${change}),summary=json_set(summary,${change}) WHERE id=?`).run(item.id); };
  const rows: Array<[string, string | null, GatePolicy | null, object?, string?, string?]> = [
    ["pp", "pp", null], ["pf", "pp", null], ["pf", "pf", null], ["pp", "pf", null], ["pi", "pp", null], ["pp", "pi", null], ["ff", "pf", null], ["pp", null, null], ["pf", null, null], ["pi", null, null],
    ["pf", "pf", gate(.5)], ["fp", "fp", gate(.5)], ["fp", "fp", gate(.5, "safety")], ["pp", "pp", gate(1, "saftey")], ["pf", null, gate(.5)], ["p-", "pp", null, missing], ["p-", "pp", null, { ...missing, chosen: true }],
    ["pp", "pp", null, undefined, "'$.error','Interrupted by daemon restart'"], ["pp", "pp", null, undefined, undefined, "'$.error','Interrupted by daemon restart'"], ["pp", "pp", null, undefined, "'$.summary.total',3"],
  ];
  expect(rows).toHaveLength(20);
  const answers: string[] = [];
  for (const [candidate, baseline, policy, extra, broken, brokenBaseline] of rows) {
    const { chosen, ...draft } = (extra ?? {}) as { chosen?: true };
    const before = baseline && await make(baseline, 0, null), after = await make(candidate, 1, policy, { ...draft, ...(chosen ? { caseIds: [tagged.cases[0].id] } : {}) });
    if (broken) patch(after, broken);
    if (before && brokenBaseline) patch(before, brokenBaseline);
    const view = await release(after.id, before ? before.id : undefined), page = decideGate(view.evidence);
    const result = await app.command(after.id, ...before ? ["--baseline", before.id] : []);
    expect(result.code, `${candidate} against ${baseline}: ${page.summary} / ${result.stderr}`).toBe(page.exitCode);
    answers.push(page.decision);
  }
  expect(new Set(answers)).toEqual(new Set(["passes", "blocked", "noDecision"]));
}, 60_000);

test("limits give the page and the command the same answer", async () => {
  run("a", "Answer", { tokens: 10 }); run("b", "Answer", { tokens: 30 }); const first = dataset([{}]), before = await grade(first, ["a"]), after = await grade(first, ["b"]);
  const { evidence } = await release(after.id, before.id);
  for (const totalTokens of [19, 20]) expect((await app.command(after.id, "--baseline", before.id, "--max-token-increase", String(totalTokens))).code).toBe(decideGate(evidence, { totalTokens }).exitCode);
}, 20_000);

describe("the approved baseline as a file", () => {
  const saved = (datasetId: string, name = "") => api(`/datasets/${datasetId}/baselines/current/file${name && `?${new URLSearchParams({ approvedBy: name })}`}`);
  test("needs an approval, stable keys and a dataset that has not changed", async () => {
    run("a"); const first = dataset([{}]), before = await grade(first, ["a"]);
    expect(await saved(first.datasetId)).toMatchObject({ status: 409, body: { code: "noBaseline" } });
    await approve(before);
    expect((await saved(first.datasetId)).body.error).toContain("no stable keys");
    // Keys that came after the approval change no answer.
    const keyed = adoptDatasetKeys(app.service, first.datasetId, { key: "support", expectedVersion: first.version });
    const { status, body } = await saved(first.datasetId, "Dana");
    expect([status, body.fileName, JSON.parse(body.text).approvedBy]).toEqual([200, "support.baseline.json", "Dana"]);
    expect((await saved(first.datasetId, "a\nb")).body.error).toContain("single line");
    expect((await saved(first.datasetId, `sk-proj-${"a1B2".repeat(12)}`)).body.error).toContain("credentials");
    edit(keyed, cases => cases.map(item => ({ ...item, input: "Other" })));
    expect(await saved(first.datasetId)).toMatchObject({ status: 409 });
  });
  test("gives the same report as the approved experiment, and refuses what does not fit", async () => {
    run("a"); run("b", "Refused", { tokens: 25 }); run("c", "Answer", { input: "Something else" }); const { datasetId, version } = dataset([{}]), revision = adoptDatasetKeys(app.service, datasetId, { key: "support", expectedVersion: version });
    const before = await grade(revision, ["a"]), after = await grade(revision, ["b"]); await approve(before);
    const file = JSON.parse((await saved(datasetId)).body.text), ask = (id: string, body: unknown) => api(`/experiments/${id}/report`, body);
    const withFile = (await ask(after.id, { baselineFile: file })).body, local = (await api(`/experiments/${after.id}/report?baseline=approved&include=metrics`)).body;
    expect(withFile.gate).toEqual({ ...withFile.gate, pass: false, reasons: local.gate.reasons });
    expect(withFile.comparison).toEqual({ ...local.comparison, baselineId: `file:${file.digest.slice(0, 16)}`, metrics: undefined });
    expect(withFile.baselineFile).toEqual({ approvedAt: file.approvedAt, digest: file.digest });
    // The experiment that the file was made from is no evidence against itself.
    expect((await ask(before.id, { baselineFile: file })).body.error).toContain("is the approved baseline");
    expect((await ask((await grade(revision, ["c"])).id, { baselineFile: file })).body.gate.pass).toBe(false);
    // Neither is another experiment of the same run, nor the first one after its approval has ended.
    const again = await grade(revision, ["a"]);
    expect((await ask(again.id, { baselineFile: file })).body.gate).toMatchObject({ pass: false, decision: "blocked" });
    await api(`/datasets/${datasetId}/baselines/current`, undefined, "DELETE");
    expect((await ask(before.id, { baselineFile: file })).body.gate).toMatchObject({ pass: false, decision: "blocked" });
    for (const body of [{}, { baselineFile: file, extra: 1 }, { baselineFile: { ...file, note: "x" } }, { baselineFile: "approved" }]) expect((await ask(after.id, body)).status).toBeGreaterThanOrEqual(400);
    edit(revision, cases => cases.map(item => ({ ...item, tags: ["money"] })));
    expect((await ask(after.id, { baselineFile: file })).body.gate).toMatchObject({ pass: false, decision: "noDecision" });
  });
});
