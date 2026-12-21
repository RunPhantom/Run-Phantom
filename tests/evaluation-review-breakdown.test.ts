import { expect, test } from "bun:test";
import { caseAfterReview, judgeCalibration, previewThreshold, reviewBreakdown } from "../app/src/components/evaluations/review-model";
import type { Review, Status } from "../src/evaluations/protocol";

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
