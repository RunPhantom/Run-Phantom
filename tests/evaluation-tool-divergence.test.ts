import { describe, expect, test } from "bun:test";
import { compareToolPaths } from "../app/src/components/evaluations/tool-divergence";
import type { CaseResult, Snapshot, ToolArgumentEvidence } from "../src/evaluations/protocol";

type Evidence = Pick<CaseResult, "snapshot" | "inputMatch">;
function path(...names: string[]): Evidence {
  const tools = names.map((name, index) => ({
    name, spanId: `s${index}`, startedAt: index * 20, endedAt: index * 20 + 10, error: false,
    arguments: { status: "available", source: "inputPayload", value: { orderId: "private-order", lines: [1, 2] } } as ToolArgumentEvidence,
  }));
  const snapshot: Snapshot = {
    version: 1, runId: "run", runName: "name", capturedAt: 100, complete: true, warnings: [], input: "checkout",
    output: { value: "ok", spanId: "root", source: "agentRoot", complete: true }, tools, toolsComplete: true,
    metrics: { inputTokens: null, outputTokens: null, totalTokens: null, durationMs: null, costUsd: null, toolCalls: tools.length, errorSpans: 0 },
    models: [], redacted: false, truncated: false,
  };
  return { inputMatch: "match", snapshot };
}

describe("first observed change in a frozen tool path", () => {
  test("aligns repeated names by position and compares nested arguments without copying private values", () => {
    const left = path("pay", "pay", "submit"), right = path("pay", "pay", "retry");
    right.snapshot.tools[0].arguments!.value = { lines: [1, 2], orderId: "private-order" };
    right.snapshot.tools[1].arguments!.value = { orderId: "private-order", lines: [2, 1] };
    const result = compareToolPaths(left, right);
    expect(result).toMatchObject({ kind: "different", index: 1, change: "arguments" });
    expect(JSON.stringify(result)).not.toMatch(/orderId|private-order|lines|pay|submit/);
    expect(right.snapshot.tools[1].arguments!.value).toEqual({ orderId: "private-order", lines: [2, 1] });
  });
  test("reports the first different tool, extra call or shorter path without inventing a step", () => {
    const full = path("pay", "pay", "submit");
    expect(compareToolPaths(full, path("pay", "retry", "submit"))).toMatchObject({ kind: "different", index: 1, change: "name" });
    const short = path("pay", "pay");
    expect(compareToolPaths(short, full)).toMatchObject({ kind: "different", index: 2, change: "extra" });
    expect(compareToolPaths(full, short)).toMatchObject({ kind: "different", index: 2, change: "ended" });
    expect(compareToolPaths(path(), full)).toMatchObject({ kind: "different", index: 0, change: "extra" });
    expect(compareToolPaths(path(), path())).toMatchObject({ kind: "same", count: 0 });
  });
  test("distinguishes a new error from a recovery and avoids inferring success from unknown statuses", () => {
    const good = path("pay"), bad = path("pay");
    bad.snapshot.tools[0].error = true; bad.snapshot.metrics.errorSpans = 1;
    expect(compareToolPaths(good, bad)).toMatchObject({ kind: "different", index: 0, change: "error" });
    expect(compareToolPaths(bad, good)).toMatchObject({ kind: "different", index: 0, change: "recovery" });
    good.snapshot.metrics.errorSpans = null;
    expect(compareToolPaths(good, bad)).toMatchObject({ kind: "same", errorsUnknown: true });
  });
  test("reports changed arguments beside a changed error state at the same step", () => {
    const step = (orderId: string, error: boolean) => {
      const row = path("refund");
      row.snapshot.tools[0].arguments!.value = { orderId }; row.snapshot.tools[0].error = error;
      row.snapshot.metrics.errorSpans = Number(error);
      return row;
    };
    for (const [change, before, after] of [["error", false, true], ["recovery", true, false]] as const) {
      expect(compareToolPaths(step("A", before), step("private-wrong", after))).toMatchObject({ kind: "different", index: 0, change, argumentsChanged: true });
      expect(compareToolPaths(step("A", before), step("A", after))).toMatchObject({ kind: "different", index: 0, change, argumentsChanged: false });
      const unknown = step("A", after);
      delete unknown.snapshot.tools[0].arguments;
      expect(compareToolPaths(step("A", before), unknown)).toMatchObject({ change, argumentsChanged: false, argumentsUnknown: true });
    }
    expect(compareToolPaths(step("A", false), step("B", false))).toMatchObject({ change: "arguments", argumentsChanged: true });
    expect(JSON.stringify(compareToolPaths(step("A", false), step("private-wrong", true)))).not.toContain("private-wrong");
  });
  test("retains later name differences when earlier arguments are unavailable", () => {
    const left = path("pay", "submit"), right = path("pay", "retry");
    delete left.snapshot.tools[0].arguments;
    expect(compareToolPaths(left, right)).toMatchObject({ kind: "different", index: 1, change: "name", argumentsUnknown: true });
  });
  test("accepts recorded JSON null as an argument and keeps types distinct", () => {
    const left = path("pay"), right = path("pay");
    left.snapshot.tools[0].arguments!.value = null;
    right.snapshot.tools[0].arguments!.value = "null";
    expect(compareToolPaths(left, right)).toMatchObject({ kind: "different", change: "arguments" });
    right.snapshot.tools[0].arguments!.value = null;
    expect(compareToolPaths(left, right)).toMatchObject({ kind: "same", argumentsUnknown: false });
  });
  test.each(["missing", "withheld", "redacted", "truncated", "invalid", "incomplete"] as const)(
    "does not compare %s argument evidence", status => {
      const right = path("pay");
      right.snapshot.tools[0].arguments = { status, source: "adapterInput", value: null };
      expect(compareToolPaths(path("pay"), right)).toMatchObject({ kind: "same", argumentsUnknown: true });
    },
  );
  test("rejects unavailable placeholders, missing sources, oversized and sensitive values even when marked available", () => {
    for (const value of [undefined, { nested: ["[REDACTED]"] }, { password: "private" }, "x".repeat(8193), { nested: "__REDACTED__" }]) {
      const other = path("pay");
      other.snapshot.tools[0].arguments!.value = value;
      expect(compareToolPaths(path("pay"), other)).toMatchObject({ kind: "same", argumentsUnknown: true });
    }
    const other = path("pay");
    other.snapshot.tools[0].arguments!.source = null;
    expect(compareToolPaths(path("pay"), other)).toMatchObject({ kind: "same", argumentsUnknown: true });
  });
  test("refuses to infer a path from a different input, a partial capture or an ambiguous tool identity", () => {
    for (const change of [
      (row: Evidence) => { row.inputMatch = "mismatch"; },
      (row: Evidence) => { row.inputMatch = "unavailable"; },
      (row: Evidence) => { row.snapshot.complete = false; },
      (row: Evidence) => { row.snapshot.toolsComplete = false; },
      (row: Evidence) => { row.snapshot.metrics.toolCalls = 3; },
      (row: Evidence) => { row.snapshot.tools[1].spanId = row.snapshot.tools[0].spanId; },
      (row: Evidence) => { row.snapshot.tools[1].name = "[REDACTED]"; },
      (row: Evidence) => { row.snapshot.tools[0].name = " "; },
    ]) {
      const row = path("check", "pay"); change(row);
      expect(compareToolPaths(row, path("different", "pay")).kind).toBe("inconclusive");
    }
  });
  test("ties, overlaps, missing, reversed and out-of-order times cannot establish the first step", () => {
    for (const [startedAt, endedAt] of [[null, 21], [1, null], [0, 20], [5, 20], [25, 20], [-1, 12], [Infinity, Infinity]]) {
      const row = path("check", "pay");
      Object.assign(row.snapshot.tools[1], { startedAt, endedAt });
      expect(compareToolPaths(path("check", "submit"), row)).toMatchObject({ kind: "inconclusive", reason: "timing" });
    }
    const row = path("check", "pay");
    row.snapshot.tools[0].endedAt = 0; row.snapshot.tools[1].startedAt = 0;
    expect(compareToolPaths(row, path("check", "submit")).kind).toBe("inconclusive");
    row.snapshot.tools[1].startedAt = 10; row.snapshot.tools[0].endedAt = 10;
    expect(compareToolPaths(row, path("check", "submit"))).toMatchObject({ kind: "different", index: 1 });
  });
  test("accepts the last frozen step but never compares an oversized path", () => {
    const left = path(...Array<string>(200).fill("tool")), right = path(...Array<string>(199).fill("tool"), "last");
    expect(compareToolPaths(left, right)).toMatchObject({ kind: "different", index: 199, change: "name" });
    expect(compareToolPaths(left, path(...Array<string>(201).fill("tool"))).kind).toBe("inconclusive");
  });
});
