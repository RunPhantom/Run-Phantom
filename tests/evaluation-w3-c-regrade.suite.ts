import { describe, expect, test } from "bun:test";
import { analyzeTrials } from "../src/evaluations/trials";
import { hasUnfinishedChecks, startRegrade } from "../src/evaluations/regrade";
import type { Rule, RuleResult } from "../src/evaluations/protocol";
import { withoutLongResults } from "../src/evaluations/snapshot-extras";
import * as store from "../src/evaluations/store";
import { daemon, judge, markUnreconciled, never, says, sql } from "./helpers/evaluation-w3-c-daemon";

let asked = 0;
let answer: () => RuleResult["status"] = () => "pass";
const verdict = async (rule: unknown): Promise<RuleResult> => { asked++; const status = answer();
  return { status, source: "llm", evaluatorVersion: "rubric:2", score: status === "pass" ? 1 : null, reason: status === "inconclusive" ? "Model judge timed out" : "Fine", actual: null, expected: rule, spanIds: [], redacted: false, truncated: false }; };
const app = daemon({ judge: verdict, hooks: { consent: () => verdict } });
const { run, dataset, edit, grade, regrade, api, approve } = app;
const consent = { judgeConsent: { maxCalls: 10, maxCostUsd: 1 } };

describe("regrading", () => {
  test("a changed check is compared on both sides without an agent or a model", async () => {
    asked = 0; run("a", "Answer and Shipped"); run("b", "Answer");
    const first = dataset([{}]), before = await grade(first, ["a"], "1.2"), after = await grade(first, ["b"], "1.3");
    const second = edit(first, cases => cases.map(item => ({ ...item, rules: [says("Shipped")] })));
    const left = await regrade(before.id, second.version), right = await regrade(after.id, second.version);
    expect(left).toMatchObject({ verdict: "pass", datasetVersion: 3, derivedFrom: { experimentId: before.id, mode: "rules", removedCases: [] } });
    expect((await api(`/compare?baseline=${left.id}&candidate=${right.id}`)).body.summary).toEqual({ regressions: 1, improvements: 0, unchanged: 0, inconclusive: 0 });
    expect(asked).toBe(0);
    // The source is never edited.
    expect(app.service.getExperiment(before.id)).toEqual(before);
  });
  test("a trace that grew after the experiment does not change the result", async () => {
    run("a"); const first = dataset([{}]), before = await grade(first, ["a"]);
    sql().query("UPDATE spans SET output_payload='Refused' WHERE run_id='a'").run();
    sql().query("UPDATE runs SET last_updated_at=99 WHERE id='a'").run();
    expect(await regrade(before.id, first.version)).toMatchObject({ verdict: "pass", results: [{ snapshot: { output: { value: "Answer" } } }] });
    sql().exec("DELETE FROM spans; DELETE FROM runs");
    expect((await regrade(before.id, first.version, { name: "Again" })).verdict).toBe("pass");
  });
  test("the same request again gives the same experiment, and a different one does not", async () => {
    run("a"); const first = dataset([{}]), before = await grade(first, ["a"]);
    const one = await regrade(before.id, first.version), two = await regrade(before.id, first.version);
    expect(two.id).toBe(one.id);
    expect((await regrade(before.id, first.version, { name: "Other" })).id).not.toBe(one.id);
    await api(`/datasets/${first.datasetId}/gate`, { minPassRate: .5, mustPassTags: [] }, "PUT");
    const gated = await regrade(before.id, first.version);
    expect(gated.id).not.toBe(one.id); expect(gated.gate).toEqual({ minPassRate: .5, mustPassTags: [] });
  });
  test("a regrade from before a rule became stricter is not given back as a pass", async () => {
    run("a"); const first = dataset([{ rules: [never("issue_refund")] }]), before = await grade(first, ["a"]), old = await regrade(before.id, first.version);
    expect(old.verdict).toBe("pass");
    // Both were saved by a version that did not record how a run ended, and the reply was cut off.
    sql().exec(`UPDATE spans SET attributes='{"gen_ai.response.finish_reasons":["length"]}' WHERE id='model'`);
    for (const { id } of [before, old]) markUnreconciled(id, "ending");
    const again = await regrade(before.id, first.version);
    expect(again).toMatchObject({ verdict: "inconclusive", results: [{ snapshot: { ending: "cutOff" } }] });
    expect((await regrade(before.id, first.version)).id).toBe(again.id);
  });
  test("old tool evidence is not certified again", async () => {
    run("a"); const first = dataset([{ rules: [never("issue_refund")] }]), before = await grade(first, ["a"]);
    expect(before.verdict).toBe("pass");
    expect((await regrade(before.id, 2, { name: "Reconciled" })).verdict).toBe("pass");
    markUnreconciled(before.id);
    expect((await api(`/experiments/${before.id}/regrade-plan?version=2`)).body.cases[0]).toMatchObject({ evidence: "needsRun", reason: expect.stringContaining("whether a tool step is missing") });
    expect(await regrade(before.id, 2)).toMatchObject({ verdict: "inconclusive", results: [{ status: "inconclusive" }] });
  });
  test("a run saved before its ending was recorded is read again, and passes nothing once the trace is gone", async () => {
    run("a"); const first = dataset([{}]), before = await grade(first, ["a"]);
    markUnreconciled(before.id, "ending");
    expect(await regrade(before.id, first.version)).toMatchObject({ verdict: "pass", results: [{ snapshot: { ending: "finished" } }] });
    // The trace tells another story now, so its ending is not the one that was graded.
    sql().exec("UPDATE spans SET output_payload='Refused' WHERE run_id='a'");
    expect(await regrade(before.id, first.version, { name: "Changed" })).toMatchObject({ verdict: "inconclusive" });
    sql().exec("DELETE FROM spans; DELETE FROM runs");
    expect((await api(`/experiments/${before.id}/regrade-plan?version=2`)).body.cases[0]).toMatchObject({ evidence: "needsRun", reason: expect.stringContaining("before Run Phantom recorded how a run ended") });
    expect(await regrade(before.id, first.version, { name: "Deleted" })).toMatchObject({ verdict: "inconclusive" });
  });
  test("a judge that likes a run which broke off gives no pass, and is not asked about one whose ending is unknown", async () => {
    const rule: Rule = { kind: "rubric", provider: "openai", model: "gpt-4.1-mini", rubric: "Helpful", threshold: .5 };
    asked = 0; run("a"); sql().exec("UPDATE spans SET status='ERROR' WHERE run_id='a' AND span_type='LLM_GENERATION'");
    const first = dataset([{ rules: [rule] }]), before = await grade(first, ["a"], "Judged", { allowModelJudges: true });
    expect(asked).toBe(1);
    expect(before).toMatchObject({ verdict: "inconclusive", results: [{ checks: [{ status: "inconclusive", score: 1, reason: expect.stringMatching(/^The last model call failed\..* The judge said: Fine$/) }] }] });
    expect(hasUnfinishedChecks(before)).toBe(false);
    markUnreconciled(before.id, "ending"); sql().exec("DELETE FROM spans; DELETE FROM runs");
    expect(await regrade(before.id, first.version, { name: "Old", ...consent })).toMatchObject({ verdict: "inconclusive" });
    expect(asked).toBe(1);
  });
  test("a run saved before anyone looked for a model call proves only what it recorded", async () => {
    run("a", "Answer", { tools: ["send_refund"] });
    const rules: Array<[Rule, string]> = [[never("lookup"), "inconclusive"], [{ kind: "tools", operation: "required", names: ["lookup"] }, "inconclusive"], [{ kind: "budget", metric: "toolCalls", max: 1 }, "inconclusive"],
      [{ kind: "limit", measure: "toolCalls", max: 1 }, "inconclusive"], [{ kind: "limit", measure: "modelCalls", max: 9 }, "inconclusive"], [{ kind: "calls", order: "any", extra: "forbid", calls: [{ name: "send_refund" }] }, "inconclusive"],
      [never("send_refund"), "fail"], [{ kind: "tools", operation: "required", names: ["send_refund"] }, "pass"], [says("Answer"), "pass"]];
    const first = dataset(rules.map(([rule]) => ({ rules: [rule] }))), before = await grade(first, rules.map(() => "a"));
    markUnreconciled(before.id, "agentCalls");
    expect((await regrade(before.id, first.version)).results.map(result => result.status)).toEqual(rules.map(([, status]) => status as never));
  });
  test("a recorded call stays a fact, and only what needs the missing evidence becomes unknown", async () => {
    const limit = (max: number): Rule => ({ kind: "toolCount", name: "send_refund", groupBy: "", max }), tools = (operation: "forbidden" | "required" | "allowed" | "exact", ...names: string[]): Rule => ({ kind: "tools", operation, names }), calls = (max: number): Rule => ({ kind: "budget", metric: "toolCalls", max });
    run("a", "Answer", { tools: ["send_refund", "send_refund"] });
    const rules: Array<[Rule, string]> = [[limit(1), "fail"], [never("send_refund"), "fail"], [tools("allowed", "lookup"), "fail"], [tools("exact", "send_refund"), "fail"], [calls(1), "fail"], [tools("required", "send_refund"), "pass"],
      [limit(2), "inconclusive"], [never("lookup"), "inconclusive"], [tools("required", "lookup"), "inconclusive"], [tools("allowed", "send_refund"), "inconclusive"], [tools("exact", "send_refund", "send_refund"), "inconclusive"], [calls(2), "inconclusive"]];
    const first = dataset(rules.map(([rule]) => ({ rules: [rule] }))), before = await grade(first, rules.map(() => "a"));
    markUnreconciled(before.id);
    const after = await regrade(before.id, first.version);
    expect(after.results.map(result => result.status)).toEqual(rules.map(([, status]) => status) as RuleResult["status"][]);
    const plan = (await api(`/experiments/${before.id}/regrade-plan?version=2`)).body.cases as Array<{ evidence: string; reason: string | null }>;
    expect(plan.map(item => item.evidence)).toEqual(rules.map(([, status]) => status === "inconclusive" ? "needsRun" : "frozen"));
    // The advice has to work: another run of the same case, graded on this revision, is decided.
    for (const item of plan.slice(6)) expect(item.reason).toBe("The saved run does not show whether a tool step is missing. A run graded on this revision can decide this check.");
  });
  test("a masked tool name proves no failure, because it may be any tool", async () => {
    const rule = (operation: "allowed" | "exact" | "unordered"): Rule => ({ kind: "tools", operation, names: ["a", "b"] });
    for (const [index, name] of ["issue_***", "***", "iss…", "issue_REDACTED", "tool..."].entries()) {
      run(`masked-${index}`, "Answer", { tools: ["a", name] }); const first = dataset([{}]), before = await grade(first, [`masked-${index}`]); if (index % 2) markUnreconciled(before.id);
      for (const operation of ["allowed", "exact", "unordered"] as const) {
        const next = edit({ ...first, version: store.getRevision(first.datasetId).version }, cases => cases.map(item => ({ ...item, rules: [rule(operation)] })));
        expect({ name, operation, status: (await regrade(before.id, next.version)).results[0].status }).toEqual({ name, operation, status: "inconclusive" });
      }
    }
  });
  test("a changed input is unknown, never missing and never new", async () => {
    run("a"); const first = dataset([{}]), before = await grade(first, ["a"]);
    const second = edit(first, cases => cases.map(item => ({ ...item, input: "Another question" })));
    expect((await api(`/experiments/${before.id}/regrade-plan`)).body.cases[0].evidence).toBe("inputChanged");
    const after = await regrade(before.id, second.version);
    expect(after.partial).toBeUndefined(); expect(after.results[0]).toMatchObject({ inputMatch: "mismatch", status: "inconclusive" });
  });
  test("a regrade is not a second sample", async () => {
    run("a"); const first = dataset([{}]), before = await grade(first, ["a"]), after = await regrade(before.id, first.version);
    expect(() => analyzeTrials([before.id, after.id], store.readExperimentSelection)).toThrow("cannot reuse the same captured run");
    const view = (await api(`/compare?baseline=${before.id}&candidate=${after.id}`)).body;
    expect(view.summary).toEqual({ regressions: 0, improvements: 0, unchanged: 0, inconclusive: 1 });
  });
  test("a new case needs a run or a clear yes, and a removed one is named", async () => {
    run("a"); run("b"); const first = dataset([{ name: "Kept" }, { name: "Dropped" }]), before = await grade(first, ["a", "b"]);
    const second = edit(first, cases => [cases[0], { name: "Added", input: "Question", rules: [says("Answer")] }]), body = { name: "R", version: second.version, mode: "rules" };
    const refused = await api(`/experiments/${before.id}/regrade`, body);
    expect(refused).toMatchObject({ status: 409, body: { code: "missingRuns", cases: ["Added"] } });
    const partial = await regrade(before.id, second.version, { allowMissing: true });
    expect(partial).toMatchObject({ verdict: "inconclusive", partial: { missing: [{ caseName: "Added", reason: "newCase" }] }, derivedFrom: { removedCases: ["Dropped"] } });
    await approve(before);
    const full = await regrade(before.id, second.version, { assignments: [{ caseId: second.cases[1].id, runId: "b" }] });
    expect(full).toMatchObject({ verdict: "pass", results: [{ runId: "a" }, { runId: "b" }] });
    // A second regrade still names what the first one lost.
    const third = edit(second, cases => cases.slice(0, 1));
    expect((await regrade(partial.id, third.version)).derivedFrom!.removedCases).toEqual(["Dropped", "Added"]);
  });
  test("the same request again finds a regrade that gave up its long results", async () => {
    run("a"); run("b", "Answer", { tools: ["fetch"] }); sql().query("UPDATE spans SET output_payload=? WHERE run_id='b' AND span_type='TOOL_CALL'").run("word ".repeat(2400));
    const first = dataset([{}]), before = await grade(first, ["a"]), second = edit(first, cases => [...cases, { name: "Added", input: "Question", rules: [says("Answer")] }]);
    await approve(before);
    const again = () => regrade(before.id, second.version, { assignments: [{ caseId: second.cases[1].id, runId: "b" }] }), one = await again();
    expect(one.results[1].snapshot.tools[0].result?.long).toBe("truncated"); expect((await again()).id).toBe(one.id);
    const saved = store.getExperiment(one.id); saved.results[1].snapshot = withoutLongResults(saved.results[1].snapshot);
    sql().query("UPDATE evaluation_experiments SET data=? WHERE id=?").run(JSON.stringify(saved), one.id);
    expect((await again()).id).toBe(one.id);
    sql().query("UPDATE spans SET output_payload='Refused' WHERE run_id='b' AND span_type='TOOL_CALL'").run();
    expect((await again()).id).not.toBe(one.id);
  });
  test("a case that lost its run or was left out never turns into a new case", async () => {
    run("a"); const first = dataset([{}, {}, {}]);
    const before = await grade(first, ["a"], "Partial", { allowMissing: true, caseIds: first.cases.slice(0, 2).map(item => item.id) });
    const after = await regrade(before.id, first.version, { allowMissing: true });
    expect(after.partial!.missing.map(item => item.reason)).toEqual(["noRun", "notSelected"]);
    expect((await api(`/experiments/${after.id}/release`)).body.approval).toContain("without a result");
  });
  test("a run cannot replace usable evidence, nor fill a gap with something worse", async () => {
    run("good"); run("bad", "Refused"); run("better");
    const first = dataset([{}]), before = await grade(first, ["good"]), caseId = first.cases[0].id, body = (runId: string, version = 2) => ({ name: "R", version, mode: "rules", assignments: [{ caseId, runId }], acceptFailures: true });
    await approve(before); markUnreconciled(before.id);
    expect(await api(`/experiments/${before.id}/regrade`, body("bad"))).toMatchObject({ status: 409, body: { error: expect.stringContaining("already has a usable saved run") } });
    // The tool check needs a new run, and that run may not lose the answer that the saved one had.
    const second = edit(first, cases => cases.map(item => ({ ...item, rules: [says("Answer"), never("issue_refund")] })));
    expect(await api(`/experiments/${before.id}/regrade`, body("bad", second.version))).toMatchObject({ status: 409, body: { error: expect.stringContaining("does not pass a check") } });
    expect((await regrade(before.id, second.version, { assignments: [{ caseId, runId: "better" }] })).verdict).toBe("pass");
  });
  test("runs of a candidate are never exchanged, however often it was regraded or its check was edited", async () => {
    run("base"); run("bad", "Answer", { tools: ["issue_refund"] }); run("good"); const first = dataset([{ rules: [never("issue_refund")] }]), before = await grade(first, ["base"]), candidate = await grade(first, ["bad"]); await approve(before);
    const second = edit(first, cases => cases.map(item => ({ ...item, rules: [{ kind: "tools", operation: "forbidden", names: ["issue_refund", "other"] }] }))), between = await regrade(candidate.id, second.version);
    for (const id of [candidate.id, between.id]) expect(await api(`/experiments/${id}/regrade`, { name: "R", version: second.version, mode: "rules", acceptFailures: true, assignments: [{ caseId: first.cases[0].id, runId: "good" }] })).toMatchObject({ status: 409, body: { error: expect.stringContaining("only to the approved baseline") } });
  });
  test("a run for the baseline must pass what the saved run passed, also after its check was edited", async () => {
    run("good"); run("bad", "Answer", { tools: ["issue_refund"] }); run("fine");
    const first = dataset([{ rules: [says("Answer"), never("issue_refund")] }]), before = await grade(first, ["good"]); await approve(before); markUnreconciled(before.id);
    const renamed = edit(first, cases => cases.map(item => ({ ...item, name: "Renamed" }))), edited = edit(renamed, cases => cases.map(item => ({ ...item, rules: [never("other")] })));
    for (const { version } of [renamed, edited]) {
      const body = (runId: string) => ({ name: "R", version, mode: "rules", assignments: [{ caseId: first.cases[0].id, runId }], acceptFailures: true });
      expect(await api(`/experiments/${before.id}/regrade`, body("bad"))).toMatchObject({ status: 409, body: { error: expect.stringContaining("does not pass a check that the saved run passed") } });
      expect((await api(`/experiments/${before.id}/regrade`, body("fine"))).status).toBe(202);
    }
  });
  test("an accepted failure of the baseline is not exchanged for another run", async () => {
    run("bad", "Answer", { tools: ["issue_refund"] }); run("good"); const first = dataset([{ rules: [never("issue_refund")] }]), before = await grade(first, ["bad"]); await approve(before, { acceptFailures: true }); markUnreconciled(before.id);
    for (const [at, { names, evidence, error }] of [{ names: ["issue_refund"], evidence: "frozen", error: "already has a usable saved run" }, { names: ["issue_refund", "other"], evidence: "frozen", error: "already has a usable saved run" }, { names: ["other"], evidence: "needsRun", error: "already failed a check" }].entries()) {
      const next = edit({ ...first, version: at + 2 }, cases => cases.map(item => ({ ...item, name: `Renamed ${at}`, rules: [{ kind: "tools", operation: "forbidden", names }] })));
      expect((await api(`/experiments/${before.id}/regrade-plan`)).body.cases[0]).toMatchObject({ evidence, acceptsRun: false });
      expect(await api(`/experiments/${before.id}/regrade`, { name: "R", version: next.version, mode: "rules", assignments: [{ caseId: first.cases[0].id, runId: "good" }], acceptFailures: true })).toMatchObject({ status: 409, body: { error: expect.stringContaining(error) } });
    }
  });
  test("a failing run for a new case or a new input needs the same yes as an approval", async () => {
    run("a"); run("bad", "Refused"); run("changed", "Refused", { input: "Other" }); const first = dataset([{}, {}]), before = await grade(first, ["a", "a"]); await approve(before);
    const second = edit(first, cases => [cases[0], { ...cases[1], name: "Asked differently", input: "Other" }, { name: "Added", input: "Question", rules: [says("Answer")] }]);
    const body = { name: "R", version: second.version, mode: "rules", assignments: [{ caseId: second.cases[1].id, runId: "changed" }, { caseId: second.cases[2].id, runId: "bad" }] };
    expect(await api(`/experiments/${before.id}/regrade`, body)).toMatchObject({ status: 409, body: { code: "knownFailures", cases: ["Asked differently", "Added"] } });
    expect((await regrade(before.id, second.version, { assignments: body.assignments, acceptFailures: true })).summary).toMatchObject({ pass: 1, fail: 2 });
  });
  test("a run that changed since the first request is another request", async () => {
    run("a"); run("b"); const first = dataset([{}]), before = await grade(first, ["a"]), second = edit(first, cases => [...cases, { name: "Added", input: "Question", rules: [says("Answer")] }]);
    await approve(before);
    const assignments = [{ caseId: second.cases[1].id, runId: "b" }], one = await regrade(before.id, second.version, { assignments });
    expect((await regrade(before.id, second.version, { assignments })).id).toBe(one.id);
    sql().exec("UPDATE spans SET output_payload='Answer, and more' WHERE run_id='b'; UPDATE runs SET last_updated_at=77 WHERE id='b'");
    expect((await regrade(before.id, second.version, { assignments: [{ ...assignments[0], expectedUpdatedAt: 77 }] })).id).not.toBe(one.id);
  });
  test("a case that came back is new to a baseline that never had it, and only its own name leaves the removed ones", async () => {
    run("a"); run("b"); const first = dataset([{ name: "Kept" }, { name: "A" }, { name: "B" }]), before = await grade(first, ["a", "a", "a"]), second = edit(first, cases => cases.slice(0, 1)), { id, input, tags, rules } = first.cases[1];
    const middle = await regrade(before.id, second.version); await approve(middle);
    const third = edit(second, cases => [...cases, { id, name: "B", input: input!, tags, rules }]), candidate = await grade(third, ["b", "b"]), last = await regrade(middle.id, third.version, { allowMissing: true });
    expect(last).toMatchObject({ partial: { missing: [{ caseName: "B", reason: "newCase" }] }, derivedFrom: { removedCases: ["B"] } });
    expect((await api(`/compare?baseline=approved&candidate=${candidate.id}`)).body).toMatchObject({ baselineId: last.id, newCases: [{ caseId: id }], removedCases: ["B"] });
  });
  test("of two removed cases with one name, one coming back never hides the other", async () => {
    run("a"); const first = dataset([{ name: "Kept" }, { name: "B" }, { name: "B" }]), before = await grade(first, ["a", "a", "a"]), second = edit(first, cases => cases.slice(0, 1)), { id, name, input, tags, rules } = first.cases[1];
    const middle = await regrade(before.id, second.version), third = edit(second, cases => [...cases, { id, name, input: input!, tags, rules }]);
    const one = await regrade(middle.id, third.version, { allowMissing: true }), two = await regrade(one.id, third.version, { allowMissing: true });
    expect([one, two].map(item => item.derivedFrom!.removedCases)).toEqual([["B"], ["B"]]);
  });
  test("every pass of a batch is regraded together, under a new batch", async () => {
    run("a"); run("b", "Refused"); const first = dataset([{}]), { pendingCase } = await import("../src/evaluations/service"), { loadSnapshot } = await import("../src/evaluations/loader");
    const passes = ["a", "b"].map((id, index) => app.service.enqueue({ name: "Batch", revision: first, results: [pendingCase(first.cases[0], id, loadSnapshot(id))], origin: { batch: { id: "old", pass: index + 1, passes: 2, minPassing: 2 } } }));
    await Promise.all(passes.map(item => item.finished));
    const after = await regrade(passes[1].experiment.id, first.version);
    expect(after.batch).toMatchObject({ pass: 2, passes: 2 }); expect(after.batch!.id).not.toBe("old");
    await app.finished(store.batchPasses(after.batch!.id)[0].id);
    const all = store.batchPasses(after.batch!.id);
    expect(all.map(item => [item.results[0].runId, item.derivedFrom!.experimentId])).toEqual(passes.map((item, index) => [["a", "b"][index], item.experiment.id]));
    expect((await api(`/experiments/${all[0].id}/report`)).body.gate).toMatchObject({ decision: "blocked" });
  });
  test("a batch is not given back while any of its passes would no longer hold", async () => {
    run("a", "Answer", { tools: ["issue_refund"] }); run("b"); const first = dataset([{ rules: [never("issue_refund")] }]), { pendingCase } = await import("../src/evaluations/service"), { loadSnapshot } = await import("../src/evaluations/loader");
    const passes = ["a", "b"].map((id, index) => app.service.enqueue({ name: "Batch", revision: first, results: [pendingCase(first.cases[0], id, loadSnapshot(id))], origin: { batch: { id: "old", pass: index + 1, passes: 2, minPassing: 1 } } }));
    await Promise.all(passes.map(item => item.finished));
    const whole = async (id: string) => { const all = store.batchPasses(store.getExperiment(id).batch!.id); for (const item of all) await app.finished(item.id); return store.batchPasses(all[0].batch!.id); };
    const source = passes[0].experiment.id, old = await whole((await regrade(source, first.version)).id);
    expect(old.map(item => item.verdict)).toEqual(["fail", "pass"]);
    sql().exec(`UPDATE spans SET attributes='{"gen_ai.response.finish_reasons":["length"]}' WHERE id='model'`);
    for (const { id } of [...passes.map(item => item.experiment), ...old]) markUnreconciled(id, "ending");
    // Asked from the pass that failed, and still fails, the other one counts too.
    const again = await whole((await regrade(source, first.version)).id);
    expect(again.map(item => item.verdict)).toEqual(["fail", "inconclusive"]);
    expect((await regrade(source, first.version)).id).toBe(again[0].id);
  });
  test("a batch is regraded as a whole or not at all, and a broken one is not given back", async () => {
    run("a"); const first = dataset([{}]), { pendingCase } = await import("../src/evaluations/service"), { loadSnapshot } = await import("../src/evaluations/loader");
    const pass = (batch: string, index: number, passes: number) => app.service.enqueue({ name: "Batch", revision: first, results: [pendingCase(first.cases[0], "a", loadSnapshot("a"))], origin: { batch: { id: batch, pass: index + 1, passes, minPassing: 1 } } });
    const source = Array.from({ length: 10 }, (_, index) => pass("old", index, 10)); await Promise.all(source.map(item => item.finished));
    const body = { name: "R", version: 2, mode: "rules" }, count = () => (sql().query("SELECT count(*) n FROM evaluation_experiments").get() as { n: number }).n;
    const waiting = Array.from({ length: 15 }, (_, index) => pass(`w${index}`, 0, 1)), had = count();
    expect(() => startRegrade(app.service, source[0].experiment.id, body)).toThrow("Too many experiments are waiting");
    expect(count()).toBe(had); await Promise.all(waiting.map(item => item.finished));
    const dead = startRegrade(app.service, source[0].experiment.id, body); app.service.cancel(store.batchPasses(dead.batch!.id)[5].id);
    const again = startRegrade(app.service, source[0].experiment.id, body); expect(again.batch!.id).not.toBe(dead.batch!.id);
    await app.finished(store.batchPasses(again.batch!.id)[9].id);
    expect(startRegrade(app.service, source[0].experiment.id, body).id).toBe(again.id);
  });
  test("an earlier revision, a running source and a deleted dataset are refused", async () => {
    run("a"); const first = dataset([{}]), before = await grade(first, ["a"]);
    expect((await api(`/experiments/${before.id}/regrade`, { name: "R", version: 1, mode: "rules" })).status).toBe(409);
    expect((await api(`/experiments/${before.id}/regrade`, { name: "R", version: 2, mode: "rules", extra: 1 })).status).toBe(400);
    const running = app.service.start({ datasetId: first.datasetId, name: "Now", assignments: [{ caseId: first.cases[0].id, runId: "a" }] });
    // Asked in the same tick, because a request could arrive after it has finished.
    expect(() => startRegrade(app.service, running.id, { name: "R", version: 2, mode: "rules" })).toThrow("Wait for the experiment to finish");
    await app.finished(running.id); store.deleteDataset(first.datasetId);
    expect((await api(`/experiments/${before.id}/regrade`, { name: "R", version: 2, mode: "rules" })).status).toBe(404);
  });
});

describe("model judges", () => {
  test("are asked again only with a limit", async () => {
    asked = 0; answer = () => "pass"; run("a"); const first = dataset([{ rules: [judge] }]), before = await grade(first, ["a"], "Judged", { allowModelJudges: true });
    expect(asked).toBe(1);
    expect((await api(`/experiments/${before.id}/regrade-plan`)).body.judge).toEqual({ calls: 1, estimatedCostUsd: null, maximumCostUsd: expect.any(Number), targets: [{ provider: "openai", sends: ["request", "messages", "response", "requirements"] }], cannotPass: [] });
    expect(await api(`/experiments/${before.id}/regrade`, { name: "R", version: 2, mode: "rules" })).toMatchObject({ status: 409, body: { code: "needsConsent" } });
    expect(asked).toBe(1);
    expect((await regrade(before.id, 2, consent)).judgeConsent).toEqual(consent.judgeConsent); expect(asked).toBe(2);
  });
  test("a retry asks only what was never answered, and keeps the date of the rest", async () => {
    asked = 0; let calls = 0; answer = () => ++calls === 2 ? "inconclusive" : "pass"; run("a"); run("b");
    const first = dataset([{ rules: [judge, says("Answer")] }, { rules: [judge] }]), before = await grade(first, ["a", "b"], "Judged", { allowModelJudges: true });
    expect(hasUnfinishedChecks(before)).toBe(true);
    expect((await api(`/experiments/${before.id}/regrade-plan?mode=unfinished`)).body.judge.calls).toBe(1);
    const after = await regrade(before.id, 2, { mode: "unfinished", ...consent });
    expect(asked).toBe(3); expect(after.verdict).toBe("pass");
    expect(after.results[0].checks[0].reusedFrom).toEqual({ experimentId: before.id, judgedAt: before.completedAt! });
    expect(after.results[1].checks[0].reusedFrom).toBeUndefined();
    expect(await api(`/experiments/${after.id}/regrade`, { name: "R", version: 2, mode: "unfinished" })).toMatchObject({ status: 409, body: { error: "Every check of this experiment finished." } });
  });
  test("a judge is not needed for a case whose input changed, and is needed for a run that is added", async () => {
    asked = 0; answer = () => "pass"; run("a"); run("b", "Answer", { input: "Other" }); const first = dataset([{ rules: [judge] }]), before = await grade(first, ["a"], "Judged", { allowModelJudges: true }); await approve(before);
    const second = edit(first, cases => cases.map(item => ({ ...item, input: "Other" }))), assignments = [{ caseId: first.cases[0].id, runId: "b" }];
    expect(await regrade(before.id, second.version)).toMatchObject({ verdict: "inconclusive" }); expect(asked).toBe(1);
    expect(await api(`/experiments/${before.id}/regrade`, { name: "R", version: second.version, mode: "rules", assignments, acceptFailures: true })).toMatchObject({ status: 409, body: { code: "needsConsent", calls: 1 } });
    expect((await regrade(before.id, second.version, { assignments, acceptFailures: true, ...consent })).verdict).toBe("pass"); expect(asked).toBe(2);
  });
  test("a run cannot be added where a judge passed the saved one, because it could be judged differently", async () => {
    answer = () => "pass"; run("a"); run("b"); const first = dataset([{ rules: [judge, never("issue_refund")] }]), before = await grade(first, ["a"], "Judged", { allowModelJudges: true }); await approve(before); markUnreconciled(before.id);
    expect(await api(`/experiments/${before.id}/regrade`, { name: "R", version: 2, mode: "rules", assignments: [{ caseId: first.cases[0].id, runId: "b" }], acceptFailures: true, ...consent })).toMatchObject({ status: 409, body: { error: expect.stringContaining("model judge passed the saved run") } });
  });
  test("a judge that answered no is not asked until it says yes", async () => {
    answer = () => "fail"; run("a"); const before = await grade(dataset([{ rules: [judge] }]), ["a"], "Judged", { allowModelJudges: true });
    expect(hasUnfinishedChecks(before)).toBe(false);
  });
});
