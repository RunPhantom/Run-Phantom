import type { DatasetCase, DatasetFileV2, Rule } from "../../src/evaluations/protocol";
import { EvaluationError } from "../../src/evaluations/validation-primitives";
import type { CaseReaders, FileCase, SavedDataset } from "../../src/evaluations/dataset-file";

/** A small reader, so that these tests do not change when a check or the redaction does. The foundation tests use the real one. */
export const readers: CaseReaders = {
  parseRule(value) {
    const rule = structuredClone(value) as Rule;
    if (!rule || typeof rule !== "object" || typeof rule.kind !== "string") throw new EvaluationError("unsupported rule kind");
    if (rule.kind === "output" && (typeof rule.value !== "string" || !rule.value.trim() || rule.value.length > 4096)) {
      throw new EvaluationError("expected output must be a nonempty string of at most 4096 characters");
    }
    // The real one counts the JSON form, so quotes and line breaks take two characters each.
    if (rule.kind === "output" && JSON.stringify(rule.value).length > 4096) throw new EvaluationError("expected value exceeds its size limit");
    return rule;
  },
  keepsText: text => new TextEncoder().encode(text).byteLength <= 16 * 1024 && !/\bsk-(?:proj|ant)-\w{20}|\[REDACTED\]|password=/.test(text),
};

export const contains = (value: string): Rule => ({ kind: "output", operation: "contains", value });
/** The check that an import makes from an expected answer. */
export const saysAnswer = (text: string): Rule => ({ kind: "value", from: { in: "response" }, test: { is: "contains", text, wholeWords: true, ignoreTypography: true } });
export const fileCase = (key: string, changes: Partial<FileCase> = {}): FileCase => ({ key, name: `Case ${key}`, input: `Input ${key}`, rules: [contains("done")], ...changes });
export const datasetFile = (cases: FileCase[], changes: Partial<DatasetFileV2> = {}): DatasetFileV2 =>
  ({ format: "runphantom-evaluations/v2", key: "refunds", name: "Refunds", cases, ...changes });

export const savedCase = (key: string | undefined, changes: Partial<DatasetCase> = {}): DatasetCase => ({
  id: `id-${key ?? "none"}`, ...(key === undefined ? {} : { key }), name: `Case ${key}`, input: `Input ${key}`, sourceRunId: null, sourceSpanId: null, sourceOutput: null,
  tags: [], rules: [contains("done")], sourceCapturedAt: null, sourceRedacted: false, sourceTruncated: false, sourceSnapshotVersion: null, ...changes,
});
export const savedDataset = (cases: DatasetCase[], changes: Partial<SavedDataset> = {}): SavedDataset =>
  ({ datasetId: "dataset-1", version: 6, key: "refunds", name: "Refunds", gate: null, cases, ...changes });

/** One of every check a file can hold, including the kinds this wave adds. */
export const everyRule: Rule[] = [
  { kind: "output", operation: "notContains", value: "error" },
  { kind: "json" },
  { kind: "jsonPath", path: "order.id", equals: { b: [2, 1], a: null } },
  { kind: "tools", operation: "exact", names: ["lookup", "refund"] },
  { kind: "toolCount", name: "refund", groupBy: "orderId", max: 1 },
  { kind: "toolArgument", name: "refund", path: "amountUsd", equals: 129, match: "all" },
  { kind: "budget", metric: "costUsd", max: 0.05 },
  { kind: "errors", max: 0 },
  { kind: "calls", order: "same", extra: "forbid", calls: [{ name: "refund", args: { match: "partial", value: { orderId: "249" }, ignore: ["requestId"] } }] },
  { kind: "value", from: { in: "toolResult", tool: "refund", path: "status", calls: "every" }, test: { is: "notContains", text: "pending", ignoreCase: true } },
  { kind: "shape", from: { in: "responseJson", path: "" }, shape: { type: "object", fields: { id: { type: "string" }, items: { type: "array", items: { type: "any" }, minItems: 1 } }, extra: "forbid" } },
  { kind: "limit", measure: "toolCalls", tool: "refund", min: 1, max: 1 },
  { kind: "reported", name: "refund-matches-ledger", minScore: 0.5, checkerVersion: "3" },
  { kind: "rubric", provider: "openai", model: "judge", rubric: "Is it polite?", threshold: 1, evidence: { toolPath: true, expectedAnswer: true }, requirements: [{ id: "polite", text: "The reply is polite" }] },
];
