import { EVALUATION_LIMITS as L, UNAVAILABLE_EVIDENCE, type Rule, type RuleResult, type Snapshot, type Status } from "./protocol";
import { redactText, sanitizeWithReport } from "../verification/serialization";
import { selectPath } from "../verification/state-select";
import { structurallyEqual } from "../verification/predicates";
import { isToolName, parseId } from "./validation";
import { boundJudgeUsage } from "./judge-usage";
import { DuplicateJsonKeyError, LossyJsonNumberError, parseUniqueJsonEvidence } from "./json-evidence";

import { CONTENT_MISSING, doubtReason, mayHaveMoreRuns, recordedTools, toolEvidence } from "./tool-evidence";
import { checkToolPath, countAttempts } from "./tool-policy";

export const CODE_EVALUATOR_VERSION = "code:2";
export const RUBRIC_EVALUATOR_VERSION = "rubric:2";
export const TOOL_ARGUMENT_EVALUATOR_VERSION = "toolargs:2";
export function evaluatorVersion(rule: Rule): string {
  if (rule.kind === "rubric") return RUBRIC_EVALUATOR_VERSION;
  if (rule.kind === "toolArgument") return TOOL_ARGUMENT_EVALUATOR_VERSION;
  if (rule.kind === "toolCount") return "toolcount:1";
  if (rule.kind === "tools") return "trajectory:1";
  if (rule.kind === "jsonPath") return "jsonpath:1";
  return CODE_EVALUATOR_VERSION;
}

const encoder = new TextEncoder();
/** Bound untrusted evidence separately from the outcome metadata, which must retain its types. */
export function boundRuleResult(result: RuleResult): RuleResult {
  let redacted = result.redacted, truncated = result.truncated;
  const safe = (value: unknown): unknown => {
    const cleaned = sanitizeWithReport(value);
    redacted ||= !!cleaned.redacted; truncated ||= !!cleaned.truncation;
    if (encoder.encode(JSON.stringify(cleaned.value)).byteLength > 700) { truncated = true; return "[TRUNCATED]"; }
    return cleaned.value;
  };
  const reason = safe(result.reason);
  const actual = safe(result.actual), expected = safe(result.expected);
  const spanIds = result.spanIds.filter((id) => {
    try { parseId(id); return true; } catch { redacted = true; return false; }
  }).slice(0, 5);
  truncated ||= spanIds.length !== result.spanIds.length || typeof reason === "string" && reason.length > L.MAX_REASON;
  const out: RuleResult = { status: result.status, source: result.source, evaluatorVersion: result.evaluatorVersion,
    score: result.score, reason: (typeof reason === "string" ? reason : "Evaluation evidence was unavailable").slice(0, L.MAX_REASON),
    actual, expected, spanIds, redacted, truncated };
  const usage = result.source === "llm" ? boundJudgeUsage(result.usage) : undefined;
  if (usage) out.usage = usage;
  if (out.evaluatorVersion.length > 64 || redactText(out.evaluatorVersion) !== out.evaluatorVersion || !/^[a-z]+:\d+$/.test(out.evaluatorVersion)) {
    out.evaluatorVersion = out.source === "llm" ? RUBRIC_EVALUATOR_VERSION : CODE_EVALUATOR_VERSION;
    out.status = "inconclusive"; out.score = null; out.reason = "Evaluator returned invalid version metadata"; out.truncated = true;
  }
  if (out.score !== null && (!Number.isFinite(out.score) || out.score < 0 || out.score > 1)) {
    out.status = "inconclusive"; out.score = null; out.reason = "Evaluator returned an invalid score";
  }
  if (encoder.encode(JSON.stringify(out)).byteLength > L.MAX_RESULT_BYTES) { out.actual = null; out.expected = null; out.truncated = true; }
  while (encoder.encode(JSON.stringify(out)).byteLength > L.MAX_RESULT_BYTES && out.spanIds.length) { out.spanIds.pop(); out.truncated = true; }
  if (encoder.encode(JSON.stringify(out)).byteLength > L.MAX_RESULT_BYTES) { out.reason = "Evaluation evidence was shortened to its storage limit"; out.truncated = true; }
  return out;
}

/** Evaluate only declarative local rules. Model rubrics are dispatched by the explicitly opted-in service. */
export function evaluateRule(rule: Rule, snapshot: Snapshot): RuleResult {
  const make = (status: Status, reason: string, actual: unknown = null, expected: unknown = rule, spanIds: string[] = []): RuleResult =>
    boundRuleResult({ status, source: "code", evaluatorVersion: evaluatorVersion(rule), score: status === "pass" ? 1 : status === "fail" ? 0 : null,
      reason, actual, expected, spanIds, redacted: false, truncated: false });
  const unknown = (reason: string, actual: unknown = null) => make("inconclusive", reason, actual);
  if (rule.kind === "rubric") return unknown("Model rubric requires the opted-in model evaluator");
  if (!snapshot.complete) return unknown("Captured trace is incomplete; a finished-run outcome cannot be certified");
  if (rule.kind === "budget") {
    const actual = snapshot.metrics[rule.metric];
    const recorded = snapshot.tools.length;
    if (rule.metric === "toolCalls" && actual === null && recorded > rule.max) {
      return make("fail", `At least ${recorded} recorded tool calls exceed the declared maximum ${rule.max}`, recorded, rule.max, snapshot.tools.map((tool) => tool.spanId));
    }
    if (actual === null || !Number.isFinite(actual)) return unknown(rule.metric === "toolCalls" && snapshot.responseContentMissing ? CONTENT_MISSING : `The ${rule.metric} measurement is unavailable`);
    return make(actual <= rule.max ? "pass" : "fail", `Recorded ${rule.metric} ${actual} ${actual <= rule.max ? "is within" : "exceeds"} the declared maximum ${rule.max}`, actual, rule.max);
  }
  if (rule.kind === "errors") {
    const actual = snapshot.metrics.errorSpans;
    if (actual === null) return unknown("Recorded error count is unavailable");
    return make(actual <= rule.max ? "pass" : "fail", "Compared recorded error spans with the declared maximum", actual, rule.max);
  }
  // Historical revisions and snapshots can predate tool name validation.
  if (rule.kind === "tools" || rule.kind === "toolCount" || rule.kind === "toolArgument") {
    const names = rule.kind === "tools" ? rule.names : [rule.name];
    if (!names.every(isToolName)) return unknown("A declared tool name is invalid. Save a corrected dataset revision.");
    if (snapshot.toolsComplete && (snapshot.metrics.toolCalls !== snapshot.tools.length || snapshot.tools.some(tool => !isToolName(tool.name)))) {
      return unknown("Recorded tool identities are incomplete");
    }
  }
  if (rule.kind === "toolCount") {
    const result = countAttempts(rule, snapshot);
    return make(result.status, result.reason, result.actual, rule, result.spanIds);
  }
  if (rule.kind === "tools") {
    const { status, reason } = checkToolPath(rule, snapshot), tools = recordedTools(snapshot);
    return make(status, reason, tools.map((tool) => tool.name), rule.names, tools.map((tool) => tool.spanId));
  }
  if (rule.kind === "toolArgument") {
    const calls = recordedTools(snapshot).filter((tool) => tool.name === rule.name);
    const evidence = toolEvidence(snapshot), missingCalls = mayHaveMoreRuns(evidence, rule.name);
    let unavailable = missingCalls;
    const observations: Array<{ spanId: string; found: boolean; value: unknown }> = [];
    for (const tool of calls) {
      const captured = tool.arguments;
      if (captured?.status !== "available" || captured.source === null || tool.startedAt === null || tool.endedAt === null || tool.endedAt < tool.startedAt) {
        unavailable = true; continue;
      }
      const serialized = JSON.stringify(captured.value);
      if (serialized === undefined || UNAVAILABLE_EVIDENCE.test(serialized)) { unavailable = true; continue; }
      const selected = selectPath(captured.value, rule.path);
      const matches = selected.found && structurallyEqual(selected.value, rule.equals);
      observations.push({ spanId: tool.spanId, found: selected.found, value: selected.value });
      if (rule.match === "any" && matches || rule.match === "all" && !matches) {
        return make(matches ? "pass" : "fail", matches ? "At least one captured tool call has the declared argument value"
          : selected.found ? "A captured tool call has a different argument value" : "The declared argument path is absent from a complete captured tool input",
        selected.value, rule.equals, [tool.spanId]);
      }
    }
    if (missingCalls) return unknown(doubtReason(evidence, [rule.name]));
    if (unavailable) return unknown("Tool argument or identity evidence is missing, withheld, incomplete, redacted, truncated or invalid");
    if (!calls.length) return make("fail", "No captured call has the declared tool name", [], rule.name);
    const pass = rule.match === "all";
    return make(pass ? "pass" : "fail", pass ? "Every captured call with the declared name has the expected argument value"
      : "No captured call with the declared name has the expected argument value", observations,
    rule.equals, observations.map(({ spanId }) => spanId));
  }
  const output = snapshot.output;
  if (!output.complete || output.value === null || UNAVAILABLE_EVIDENCE.test(output.value)) return unknown("The selected response is unavailable, redacted, truncated or ambiguous");
  const spanIds = output.spanId ? [output.spanId] : [];
  if (rule.kind === "output") {
    const pass = rule.operation === "equals" ? output.value === rule.value : rule.operation === "contains" ? output.value.includes(rule.value) : !output.value.includes(rule.value);
    return make(pass ? "pass" : "fail", `Applied ${rule.operation} to the selected captured response`, output.value, rule.value, spanIds);
  }
  let json: unknown;
  try { json = parseUniqueJsonEvidence(output.value); } catch (error) {
    if (error instanceof DuplicateJsonKeyError) return rule.kind === "json"
      ? make("pass", "Selected response is valid JSON with duplicate keys. The original text is retained.", output.value, "valid JSON", spanIds)
      : unknown("Duplicate keys make the captured JSON value ambiguous");
    if (error instanceof LossyJsonNumberError) return rule.kind === "json"
      ? make("pass", "Selected response is valid JSON; numeric evidence is retained as captured text", output.value, "valid JSON", spanIds)
      : unknown("Captured JSON numeric values cannot be compared without rounding, overflow or underflow");
    return make("fail", "Selected response is not valid JSON", output.value, "valid JSON", spanIds);
  }
  if (rule.kind === "json") return make("pass", "Selected response is valid JSON", json, "valid JSON", spanIds);
  const selected = selectPath(json, rule.path);
  if (!selected.found) return make("fail", "The declared own-property JSON path is absent from the complete response", null, rule.equals, spanIds);
  if (UNAVAILABLE_EVIDENCE.test(JSON.stringify(selected.value))) return unknown("Selected JSON value contains unavailable evidence");
  const pass = structurallyEqual(selected.value, rule.equals);
  return make(pass ? "pass" : "fail", "Compared the selected JSON value using structural equality", selected.value, rule.equals, spanIds);
}
