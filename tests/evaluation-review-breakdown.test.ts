import { expect, test } from "bun:test";
import { beyondChance, caseAfterReview, judgeAgreement, judgeCalibration, previewThreshold, reviewBreakdown } from "../app/src/components/evaluations/review-model";
import type { Review, Rule, Status } from "../src/evaluations/protocol";

function result(caseId: string, status: Status = "pass") {
  return { caseId, status, inputMatch: "match" as const, checks: [{ status }, { status }],
    case: { rules: [{ kind: "json" as const }, { kind: "json" as const }] } };
}
function review(caseId: string, rating: Review["rating"], createdAt: number, experimentId = "exp"): Review {
  return { id: String(createdAt), caseId, rating, experimentId, createdAt, note: "" };
}

test("review agreement uses the latest rating and only graded pairs", () => {
  const rows = [result("one"), result("two", "fail"), result("three", "inconclusive"), result("four")];
  const data = reviewBreakdown("exp", rows, [review("one", "fail", 9), review("one", "pass", 1),
    review("two", "fail", 3), review("three", "pass", 4), review("four", "pass", 5, "elsewhere")]);
  expect([data.compared, data.agreements]).toEqual([2, 1]);
  expect([...data.groups.get("Disagreements")!]).toEqual(["one"]);
  expect([...data.groups.get("Unreviewed")!]).toEqual(["four"]);
  expect([...data.groups.get("JSON syntax")!]).toEqual(["two"]);
  expect([...data.groups.get("Ungraded")!]).toEqual(["three"]);
});

test("saving a review moves to the next case still listed by the filter", () => {
  const listed = ["one", "two", "three"];
  expect(caseAfterReview(listed, new Set(["one", "two", "three"]), "two")).toBe("two");
  expect(caseAfterReview(listed, new Set(["one", "three"]), "two")).toBe("three");
  expect(caseAfterReview(listed, new Set(["one", "two"]), "three")).toBe("one");
  expect(caseAfterReview(listed, undefined, "one")).toBe("");
});

test("review sample is repeatable across display order and rating changes", () => {
  const rows = Array.from({ length: 11 }, (_, i) => result("case-" + i));
  const first = reviewBreakdown("exp", rows, []);
  const second = reviewBreakdown("exp", rows.reverse(), [review("case-1", "pass", 3)]);
  expect(first.groups.get("20% sample")!.size).toBe(3);
  expect(first.groups.get("20% sample")).toEqual(second.groups.get("20% sample"));
  expect(reviewBreakdown("exp", [], []).compared).toBe(0);
});

test("review ties follow the store's ID ordering and samples are nested", () => {
  const cases = Array.from({ length: 11 }, (_, i) => result("row-" + i));
  const ratings = [{ ...review("row-2", "pass", 44), id: "a" }, { ...review("row-2", "fail", 44), id: "b" }];
  const smaller = reviewBreakdown("exp", cases, ratings, 10);
  const larger = reviewBreakdown("exp", cases, ratings.reverse(), 50);
  expect(smaller.latest.get("row-2")?.rating).toBe("fail");
  expect(larger.latest.get("row-2")?.rating).toBe("fail");
  expect(smaller.groups.get("10% sample")?.size).toBe(2);
  expect(larger.groups.get("50% sample")?.size).toBe(6);
  for (const id of smaller.groups.get("10% sample")!) expect(larger.groups.get("50% sample")?.has(id)).toBe(true);
});

test("a threshold preview compares only single, resolved rubric judgments with a human rating", () => {
  const rubric = { kind: "rubric" as const, provider: "openai" as const, model: "example", rubric: "Use only supplied facts", threshold: 0.8 };
  const pair = (id: string, score: number, status: Status) => ({
    ...result(id, status), case: { rules: [rubric] }, checks: [{ source: "llm" as const, evaluatorVersion: "rubric:1", score, status }],
  });
  const rows = [
    pair("correct", 1, "pass"), pair("false-pass", 0.8, "pass"), pair("false-fail", 0.4, "fail"),
    pair("no-review", 1, "pass"), pair("no-score", 1, "inconclusive"),
    { ...pair("other", 0.1, "fail"), case: { rules: [{ ...rubric, rubric: "Identify mistakes" }] } },
    { ...pair("multiple", 1, "pass"), case: { rules: [rubric, rubric] } },
    { ...pair("wrong-input", 1, "pass"), inputMatch: "mismatch" as const },
    pair("invalid", Number.NaN, "pass"),
    pair("contradiction", 0.4, "pass"),
    { ...pair("invalid-threshold", 1, "pass"), case: { rules: [{ ...rubric, threshold: -1 }] } },
  ];
  const ratings = rows.filter(row => row.caseId !== "no-review")
    .map(row => review(row.caseId, ["other", "false-pass"].includes(row.caseId) ? "fail" : "pass", 1));
  const buckets = judgeCalibration(rows, reviewBreakdown("exp", rows, ratings).latest);
  expect(buckets).toHaveLength(2);
  expect(buckets[0].pairs).toHaveLength(3);
  expect(buckets[1].pairs).toHaveLength(1);
  expect(previewThreshold(buckets[0].pairs, 0.8)).toEqual({ agree: 1, falsePass: 1, falseFail: 1 });
  expect(previewThreshold(buckets[0].pairs, 0.9)).toEqual({ agree: 2, falsePass: 0, falseFail: 1 });
  expect(previewThreshold(buckets[0].pairs, 0.4)).toEqual({ agree: 2, falsePass: 1, falseFail: 0 });
  expect(rows[1].status).toEqual("pass");
  expect(rubric.threshold).toEqual(0.8);
});

test("agreement counts only cases that one judge decided", () => {
  const judge = (text: string, model = "gpt-6-luna"): Rule => ({ kind: "rubric", provider: "openai", model, rubric: "Requirements", threshold: 1, requirements: [{ id: "r1", text }] });
  const row = (caseId: string, status: Status, rules: Rule[], statuses: Status[], inputMatch: "match" | "mismatch" = "match") => ({ caseId, status, inputMatch, case: { rules },
    checks: rules.map((rule, index) => ({ source: rule.kind === "rubric" ? "llm" as const : "code" as const, status: statuses[index], score: null, evaluatorVersion: rule.kind === "rubric" ? "rubric:3" : "code:2" })) });
  const json: Rule = { kind: "json" };
  const rows = [
    row("both-pass", "pass", [json, judge("a")], ["pass", "pass"]), row("both-fail", "fail", [judge("b")], ["fail"]),
    row("missed", "pass", [judge("a")], ["pass"]), row("too-strict", "fail", [json, judge("a")], ["pass", "fail"]),
    row("other-model", "pass", [judge("a", "gpt-5.4-nano")], ["pass"]),
    row("code-failed", "fail", [json, judge("a")], ["fail", "fail"]), row("two-judges", "pass", [judge("a"), judge("b")], ["pass", "pass"]),
    row("no-answer", "inconclusive", [judge("a")], ["inconclusive"]), row("changed", "pass", [judge("a")], ["pass"], "mismatch"),
    row("not-rated", "pass", [judge("a")], ["pass"]), row("no-judge", "pass", [json], ["pass"]),
  ];
  const latest = new Map(rows.filter(item => item.caseId !== "not-rated").map(item => [item.caseId, review(item.caseId, ["both-fail", "missed", "code-failed"].includes(item.caseId) ? "fail" : "pass", 1)]));
  const [luna, nano, ...others] = judgeAgreement(rows, latest);
  expect(others).toEqual([]);
  expect(luna).toMatchObject({ bothPass: 1, bothFail: 1, falsePass: 1, falseFail: 1, undecided: 1, instructions: new Set(["a", "b"]) });
  expect(nano).toMatchObject({ bothPass: 1, bothFail: 0, falsePass: 0, falseFail: 0 });
  expect(beyondChance(luna)).toBe(0);
  expect(beyondChance(nano)).toBeNull();
  // The same model with another passing score, or with more to read, is another judge.
  const variants = [judge("a"), { ...judge("a"), threshold: 0.3 }, { ...judge("a"), evidence: { expectedAnswer: true } }] as Rule[];
  expect(judgeAgreement(variants.map((rule, index) => row(`s${index}`, "pass", [rule], ["pass"])), new Map(variants.map((_, index) => [`s${index}`, review(`s${index}`, "pass", 1)])))).toHaveLength(3);
  // Worked example: 20 + 15 of 50 agree, chance alone gives half.
  expect(beyondChance({ ...luna, bothPass: 20, bothFail: 15, falsePass: 5, falseFail: 10 })).toBeCloseTo(0.4, 10);
});
