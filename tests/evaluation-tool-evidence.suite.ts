import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import type { Rule } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { couldMean } from "../src/evaluations/tool-matching";
import { capture, LOOKUP, REFUND, type Findings, type StudyName, type Tally } from "./fixtures/tool-evidence-oracle";
import { startShares, wholeWork } from "./helpers/shared-work";

let oracle: ReturnType<typeof startShares<StudyName, Findings>>;
beforeAll(() => { oracle = startShares(path.join(import.meta.dir, "fixtures/tool-evidence-oracle.ts")); });
afterAll(() => oracle.stop());

/** What all processes found together. Fails unless they judged every trace exactly once. */
async function study(name: StudyName): Promise<{ listed: number; tallies: Findings["tallies"]; differ: string[] }> {
  const shares = await oracle.ask(name), listed = wholeWork(shares), tallies: Record<string, Tally> = {};
  for (const share of shares) for (const [label, tally] of Object.entries(share.tallies)) {
    const sum = tallies[label] ??= { worlds: 0, verdicts: 0, inconclusive: 0, avoidable: {}, mistakes: 0, wrong: [] };
    for (const key of ["worlds", "verdicts", "inconclusive", "mistakes"] as const) sum[key] += tally[key];
    for (const [check, count] of Object.entries(tally.avoidable)) sum.avoidable[check] = (sum.avoidable[check] ?? 0) + count;
    sum.wrong.push(...tally.wrong);
  }
  if (process.env.SHOW_EVIDENCE_COUNTS) for (const [label, tally] of Object.entries(tallies)) console.log(label, JSON.stringify({ ...tally, wrong: undefined }));
  return { listed, tallies, differ: shares.flatMap(share => share.differ) };
}

describe("tool evidence against an independent oracle", () => {
  test("no trace with up to three requests and three runs gets a wrong verdict", async () => {
    const { tallies: { all } } = await study("all");
    expect(all.wrong).toEqual([]);
    expect(all.worlds).toBeGreaterThan(200_000);
    // An avoidable doubt is one the oracle could settle, mostly by counting how many runs can be missing.
    expect(Object.values(all.avoidable).reduce((sum, value) => sum + value, 0) / all.verdicts).toBeLessThan(0.035);
  }, 300_000);

  test("a last reply that asks for nothing changes no verdict", async () => {
    const { differ, listed } = await study("last reply");
    expect(differ).toEqual([]);
    expect(listed).toBeGreaterThan(5_000);
  }, 120_000);

  test("a redacted, cut, dropped or withheld response never leads to a wrong verdict", async () => {
    expect((await study("unreadable")).tallies.unreadable.wrong).toEqual([]);
  }, 120_000);

  test("an empty span relies on another one only if both are certain to be the same call", async () => {
    const { tallies, differ } = await study("pairs");
    expect(tallies["pairs, another call"].wrong).toEqual([]);
    expect(tallies["pairs, same call"].wrong).toEqual([]);
    expect(differ).toEqual([]);
    expect(tallies["pairs, same call"].worlds).toBeGreaterThan(5_000);
  }, 300_000);

  test("a response in a shape that nobody has seen never leads to a wrong verdict", async () => {
    const { tallies } = await study("invented");
    expect(tallies["invented, name beside arguments"].wrong).toEqual([]);
    expect(tallies["invented, name beside arguments"].worlds).toBeGreaterThan(10_000);
    expect(tallies["invented, any place for the name"].wrong).toEqual([]);
  }, 120_000);

  test("hosted and structured-output tools without a run never lead to a wrong verdict", async () => {
    expect((await study("hosted")).tallies.hosted.wrong).toEqual([]);
  }, 300_000);

  test("a trace that records every requested call is always decisive", async () => {
    expect((await study("complete")).tallies.complete).toMatchObject({ wrong: [], inconclusive: 0 });
  });
});

describe("tool names under a namespace", () => {
  const judgeNames = (requested: string | null, recorded: string[], value: Rule) => evaluateRule(value, capture({ layout: "steps", backwards: false,
    requests: requested ? [{ id: "x", name: requested }] : [], runs: recorded.map(name => ({ id: null, name })) })).status;
  const forbidden: Rule = { kind: "tools", operation: "forbidden", names: [REFUND] }, required: Rule = { ...forbidden, operation: "required" };
  const atMostNone: Rule = { kind: "toolCount", name: REFUND, groupBy: "", max: 0 };

  test("an unrecorded request leaves every tool it could mean in doubt", () => {
    for (const name of ["mcp__billing__issue_refund", "billing.issue_refund", "billing/issue_refund", "billing:issue_refund", "billing_issue_refund", "billing-issue_refund",
      "billing-issue-refund", "mcp__billing_issue_refund", "Billing_Issue_Refund"]) {
      expect([name, ...[forbidden, required, atMostNone].map(value => judgeNames(name, [LOOKUP], value))]).toEqual([name, "inconclusive", "inconclusive", "inconclusive"]);
    }
    for (const name of ["reissue_refund", "issue_refund_status", "refund", "lookup"]) {
      expect([name, ...[forbidden, required, atMostNone].map(value => judgeNames(name, [LOOKUP], value))]).toEqual([name, name === "refund" ? "inconclusive" : "pass", name === "refund" ? "inconclusive" : "fail", name === "refund" ? "inconclusive" : "pass"]);
    }
    expect(couldMean("mcp__billing__issue_refund", "refund")).toBe(false);
  });

  test("a recorded run under a namespace is no proof that the short name never ran", () => {
    for (const name of ["mcp__billing__issue_refund", "billing.issue_refund", "Billing-issue_refund"]) {
      expect([forbidden, required, atMostNone].map(value => judgeNames(null, [name], value))).toEqual(["inconclusive", "inconclusive", "inconclusive"]);
      expect(evaluateRule(forbidden, capture({ layout: "steps", backwards: false, requests: [], runs: [{ id: null, name }] })).reason).toContain(name);
      // Closed lists compare the recorded name as written.
      expect(judgeNames(null, [name], { ...forbidden, operation: "allowed" })).toBe("fail");
    }
    // Another word in a recorded name is part of the name.
    expect(judgeNames(null, ["reissue_refund"], forbidden)).toBe("pass");
    expect(judgeNames(null, ["bulk_issue_refund"], forbidden)).toBe("pass");
    expect(judgeNames(null, ["bulk-refund"], { ...forbidden, names: ["refund"] })).toBe("pass");
  });
});
