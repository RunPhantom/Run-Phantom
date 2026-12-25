import { describe, expect, test } from "bun:test";
import { groupReason, nothingOpen, openGroups, readFailureReport } from "../app/src/pages/overview/failure-groups";
import { readableName } from "../app/src/components/evaluations/live-model";
import type { FailureGroup, FailureReport } from "../src/evaluations/protocol";

const group = (key: string, changes: Partial<FailureGroup> = {}): FailureGroup => ({ key, signatureVersion: 1, source: "error", agent: "support-agent", step: "issue_refund", errorClass: null, errorCode: null, httpStatus: null,
  pattern: "Payment provider timed out", messageUse: "compared", runs: 2, firstSeen: 1, lastSeen: 10, exampleRunIds: ["r"], state: "open", ...changes });
const report = (groups: FailureGroup[]): FailureReport => ({ days: 1, scannedRuns: 9, failedRuns: 4, ungrouped: 0, hasMore: false, groups });

describe("failure groups on Home", () => {
  test("resolved groups are left out, a group whose runs are gone stays, and what came back leads", () => {
    const groups = [group("few"), group("many", { runs: 6 }), group("fixed", { state: "resolved", runs: 9 }), group("back", { state: "returned", runs: 1 }), group("gone", { exampleRunIds: [] }), group("newer", { lastSeen: 20 })];
    expect(openGroups(report(groups)).map(item => item.key)).toEqual(["back", "many", "newer", "few", "gone"]);
  });
  test("a group says what its runs share and when messages were not available", () => {
    expect(groupReason(group("a"))).toBe("Payment provider timed out");
    expect(groupReason(group("a", { pattern: null, messageUse: "withheld", errorClass: "TimeoutError", httpStatus: 504 }))).toBe("TimeoutError HTTP 504. Error messages were withheld");
    expect(groupReason(group("a", { pattern: null, messageUse: "absent" }))).toBe("No error message was recorded");
    expect(groupReason(group("a", { source: "standingCheck", pattern: "Refund sent twice" }))).toBe("Live check failed · Refund sent twice");
  });
  test("placeholders of a pattern are shown as words, as on Repeated errors", () => {
    expect(groupReason(group("a", { pattern: "Payment gateway timed out after {number} {…}" }))).toBe("Payment gateway timed out after [number] …");
    expect(groupReason(group("a", { pattern: "Order {uuid} is locked until {time}" }))).toBe("Order [ID] is locked until [time]");
    expect(groupReason(group("a", { pattern: "{…}" }))).toBe("Error with a hidden message");
    expect(groupReason(group("a", { pattern: "{…}", errorClass: "TimeoutError", httpStatus: 504 }))).toBe("TimeoutError");
    expect(groupReason(group("a", { pattern: "{…}", errorClass: "{…}", httpStatus: 504 }))).toBe("HTTP 504");
    expect(groupReason(group("a", { pattern: null, messageUse: "withheld", errorClass: "Error{number}" }))).toBe("Error[number]. Error messages were withheld");
  });
  test("a group whose runs took different times shows one of them and says so", () => {
    expect(groupReason(group("a", { pattern: "Request timed out after 32 s" }))).toBe("Request timed out after 32 s");
    expect(groupReason(group("a", { pattern: "Request timed out after 32 s", timeVaries: true }))).toBe("Request timed out after 32 s (times differ)");
  });
  test("the recorded message of a run comes before the shortened pattern", () => {
    expect(groupReason(group("a", { pattern: "Shop {number} answered {number}", message: "Shop 7 answered 503" }))).toBe("Shop 7 answered 503");
    expect(groupReason(group("a", { pattern: "{…}", message: "lookup_order timed out after 32 s", timeVaries: true }))).toBe("lookup_order timed out after 32 s (times differ)");
    expect(readFailureReport(report([{ ...group("a"), message: 4 } as unknown as FailureGroup]), 1)).toBeNull();
  });
  test("a name is shown as it was given, unless it is hidden", () => {
    expect(readableName("Total reads {number} EUR")).toBe("Total reads {number} EUR");
    expect(readableName("GET /orders/{uuid}")).toBe("GET /orders/{uuid}");
    expect(readableName("{…}")).toBe("Hidden name");
  });
  test("one unreadable group makes the report unusable instead of breaking the page or hiding a failure", () => {
    expect(readFailureReport(report([group("a")]), 1)).not.toBeNull();
    for (const broken of [null, {}, { ...group("a"), exampleRunIds: null }, { ...group("a"), step: 4 }, { ...group("a"), lastSeen: null }]) expect(readFailureReport(report([group("b"), broken as FailureGroup]), 1)).toBeNull();
    for (const value of [null, "x", { days: 7, groups: [] }, { days: 1 }, { days: 1, groups: [] }]) expect(readFailureReport(value, 1)).toBeNull();
  });
  test("nothing needs a look only when a whole report was read and nothing in it is open", () => {
    expect(nothingOpen(report([]))).toBe(true);
    expect(nothingOpen(report([group("a", { state: "resolved" })]))).toBe(true);
    for (const value of [null, undefined, report([group("a")]), report([group("a", { runs: 0 })]), { ...report([]), hasMore: true }, { ...report([]), ungrouped: 1 }]) expect(nothingOpen(value)).toBe(false);
  });
});
