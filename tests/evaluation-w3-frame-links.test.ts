import { describe, expect, test } from "bun:test";
import { legacyEvaluationPath } from "../app/src/pages/evaluations/legacy-path";

describe("old Evaluations links", () => {
  test.each([
    ["view=evidence", "/evaluations/reports"],
    ["view=evidence&anchorKind=run&anchorId=r1&evidenceSet=s1&evidenceRevision=2", "/evaluations/reports?anchorKind=run&anchorId=r1&evidenceSet=s1&evidenceRevision=2"],
    ["view=findings", "/evaluations/reports/findings"],
    ["view=findings&anchorKind=experiment&anchorId=e1&findingComparison=c1", "/evaluations/reports/findings?anchorKind=experiment&anchorId=e1&findingComparison=c1"],
    ["view=scenarios", "/evaluations/conversations"],
    ["view=scenarios&runId=r1", "/evaluations/conversations?runId=r1"],
    ["runId=r1", "/evaluations/cases/new?runId=r1"],
    ["runId=r1&toolSpanId=t1&datasetId=d1&version=2", "/evaluations/cases/new?runId=r1&toolSpanId=t1&datasetId=d1&version=2"],
    ["section=compare&experimentId=e1", "/evaluations/compare?baseline=approved&candidate=e1"],
    ["section=compare&experimentId=e1&caseId=c1", "/evaluations/compare?baseline=approved&candidate=e1&case=c1"],
    ["section=compare", "/evaluations/compare"],
    ["section=compare&datasetId=d1", "/evaluations/compare?dataset=d1"],
    ["experimentId=e1", "/evaluations/experiments/e1"],
    ["experimentId=e1&caseId=c1", "/evaluations/experiments/e1?case=c1"],
    ["section=experiments&experimentId=e1&caseId=c1", "/evaluations/experiments/e1?case=c1"],
    ["section=analysis", "/evaluations/experiments"],
    ["section=analysis&datasetId=d1", "/evaluations/experiments?dataset=d1"],
    ["section=experiments", "/evaluations/experiments"],
    ["section=experiments&datasetId=d1", "/evaluations/experiments?dataset=d1"],
    ["datasetId=d1&version=3", "/evaluations/datasets/d1?version=3"],
    ["datasetId=d1&version=latest&section=dataset", "/evaluations/datasets/d1?version=latest"],
    ["section=dataset", "/evaluations/datasets"],
    ["section=overview", null],
    ["", null],
  ])("%s", (search, expected) => {
    expect(legacyEvaluationPath(search)).toBe(expected);
    expect(legacyEvaluationPath(`?${search}`)).toBe(expected);
  });

  test("the first match wins, in the order the old page used", () => {
    expect(legacyEvaluationPath("view=evidence&runId=r1&experimentId=e1")).toBe("/evaluations/reports?runId=r1&experimentId=e1");
    expect(legacyEvaluationPath("runId=r1&experimentId=e1&section=compare")).toBe("/evaluations/cases/new?runId=r1&experimentId=e1");
    expect(legacyEvaluationPath("experimentId=e1&datasetId=d1&version=2&section=dataset")).toBe("/evaluations/experiments/e1?datasetId=d1&version=2");
  });

  test("only view and section are dropped; repeated, empty and unknown parameters are carried over", () => {
    expect(legacyEvaluationPath("view=evidence&anchorId=&tag=a&tag=b&future=1&section=dataset")).toBe("/evaluations/reports?anchorId=&tag=a&tag=b&future=1");
    expect(legacyEvaluationPath("experimentId=e1&caseId=c1&caseId=c2&future=a%26b")).toBe("/evaluations/experiments/e1?case=c1&case=c2&future=a%26b");
    expect(legacyEvaluationPath("view=unknown&datasetId=d1&version=2")).toBe("/evaluations/datasets/d1?version=2");
  });

  test("a bad link is never repaired: Overview explains it, or the new page reports what is missing", () => {
    for (const search of [
      "experimentId=e1&experimentId=e2", "datasetId=d1&datasetId=d2&version=1", "datasetId=d1&version=1&version=2", "runId=r1&version=1&version=2",
      "section=compare&experimentId=e1&experimentId=e2", "version=2", "section=dataset&version=2", "datasetId=d1", "datasetId=&version=1", "experimentId=",
      "experimentId=..", "experimentId=a%2Fb", "experimentId=repeats", "datasetId=import&version=1", "datasetId=..&version=1", `datasetId=${"d".repeat(129)}&version=1`,
    ]) expect(legacyEvaluationPath(search), search).toBeNull();
    expect(legacyEvaluationPath("experimentId=missing")).toBe("/evaluations/experiments/missing");
    expect(legacyEvaluationPath("datasetId=d1&version=0")).toBe("/evaluations/datasets/d1?version=0");
    expect(legacyEvaluationPath("datasetId=a%2Fb&version=1")).toBe("/evaluations/datasets/a%2Fb?version=1");
  });

  test("a new address is never redirected again", () => {
    for (const search of ["dataset=d1", "candidate=e1&baseline=approved", "case=c1"]) expect(legacyEvaluationPath(search)).toBeNull();
  });
});
