import { EVALUATION_LIMITS as L, UNAVAILABLE_EVIDENCE, type Rule, type RuleResult, type Snapshot, type Status } from "./protocol";
import { redactText, sanitizeWithReport } from "../verification/serialization";
import { selectPath } from "../verification/state-select";
import { structurallyEqual } from "../verification/predicates";
import { isToolName, parseId } from "./validation";
import { boundJudgeUsage } from "./judge-usage";
import { DuplicateJsonKeyError, LossyJsonNumberError, parseUniqueJsonEvidence } from "./json-evidence";

import { countAttempts, explainTools, sameCalls } from "./tool-policy";
import { explainBudget, explainErrors, explainMismatch } from "./reasons";
import { shown } from "./checks/parsing";
import { checkFor, evidenceGap, isNewCodeRule, readsTools } from "./checks";
import { CODE_EVALUATOR_VERSION, evaluatorVersion, RUBRIC_EVALUATOR_VERSION } from "./evaluator-versions";

export { CODE_EVALUATOR_VERSION, RUBRIC_EVALUATOR_VERSION, TOOL_ARGUMENT_EVALUATOR_VERSION, evaluatorVersion } from "./evaluator-versions";

const encoder = new TextEncoder();
type Requirements = NonNullable<RuleResult["requirements"]>;
/** Returns null when the list cannot be trusted, because a verdict must not outlive the answers it was made from. */
function boundRequirements(value: Requirements, sanitize: (value: unknown) => unknown): Requirements | null {
  if (!Array.isArray(value) || !value.length || value.length > L.MAX_REQUIREMENTS || new Set(value.map(item => item?.id)).size !== value.length) return null;
  const out: Requirements = [];
  for (const { id, met, note, spanId } of value) {
    if (typeof id !== "string" || !/^[\w.-]{1,64}$/.test(id) || met !== "yes" && met !== "no" && met !== "unknown") return null;
    const text = typeof note === "string" ? sanitize(note.slice(0, L.MAX_REQUIREMENT)) : undefined;
    let step: string | undefined;
    if (spanId !== undefined) try { step = parseId(spanId); } catch { return null; }
    out.push({ id, met, ...(typeof text === "string" && text ? { note: text } : {}), ...(step === undefined ? {} : { spanId: step }) });
  }
  return out;
}
function boundReuse(value: NonNullable<RuleResult["reusedFrom"]>): RuleResult["reusedFrom"] | null {
  try { return Number.isSafeInteger(value.judgedAt) && value.judgedAt >= 0 ? { experimentId: parseId(value.experimentId), judgedAt: value.judgedAt } : null; }
  catch { return null; }
}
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
  if (result.source === "llm") {
    const unknown = (reason: string) => { out.status = "inconclusive"; out.score = null; out.reason = reason; out.truncated = true; };
    if (result.requirements !== undefined) {
      const requirements = boundRequirements(result.requirements, safe);
      out.redacted = redacted; out.truncated = truncated;
      if (requirements) out.requirements = requirements; else unknown("Evaluator returned invalid requirement answers");
    }
    if (typeof result.judgeKey === "string" && /^[a-f0-9]{64}$/.test(result.judgeKey)) out.judgeKey = result.judgeKey;
    if (result.reusedFrom !== undefined) {
      const reusedFrom = boundReuse(result.reusedFrom);
      if (reusedFrom) out.reusedFrom = reusedFrom; else unknown("Evaluator returned an invalid source for a reused result");
    }
  }
  if (out.evaluatorVersion.length > 64 || redactText(out.evaluatorVersion) !== out.evaluatorVersion || !/^[a-z]+:\d+$/.test(out.evaluatorVersion)) {
    out.evaluatorVersion = out.source === "llm" ? RUBRIC_EVALUATOR_VERSION : CODE_EVALUATOR_VERSION;
    out.status = "inconclusive"; out.score = null; out.reason = "Evaluator returned invalid version metadata"; out.truncated = true;
  }
  if (out.score !== null && (!Number.isFinite(out.score) || out.score < 0 || out.score > 1)) {
    out.status = "inconclusive"; out.score = null; out.reason = "Evaluator returned an invalid score";
  }
  if (encoder.encode(JSON.stringify(out)).byteLength > L.MAX_RESULT_BYTES) { out.actual = null; out.expected = null; out.truncated = true; }
  // The answers decide the verdict, so only their notes and steps give way.
  for (const field of ["note", "spanId"] as const) if (out.requirements && encoder.encode(JSON.stringify(out)).byteLength > L.MAX_RESULT_BYTES) {
    for (const item of out.requirements) delete item[field];
    out.truncated = true;
  }
  while (encoder.encode(JSON.stringify(out)).byteLength > L.MAX_RESULT_BYTES && out.spanIds.length) { out.spanIds.pop(); out.truncated = true; }
  if (encoder.encode(JSON.stringify(out)).byteLength > L.MAX_RESULT_BYTES) { out.reason = "Evaluation evidence was shortened to its storage limit"; out.truncated = true; }
  return out;
}

/** Evaluate only declarative local rules. Model rubrics are dispatched by the explicitly opted-in service. */
export function evaluateRule(rule: Rule, snapshot: Snapshot, options: { frozenEvidence?: true } = {}): RuleResult {
  const make = (status: Status, reason: string, actual: unknown = null, expected: unknown = rule, spanIds: string[] = []): RuleResult =>
    boundRuleResult({ status, source: "code", evaluatorVersion: evaluatorVersion(rule), score: status === "pass" ? 1 : status === "fail" ? 0 : null,
      reason, actual, expected, spanIds, redacted: false, truncated: false });
  const unknown = (reason: string, actual: unknown = null) => make("inconclusive", reason, actual);
  if (rule.kind === "rubric") return unknown("Model rubric requires the opted-in model evaluator");
  if (!snapshot.complete) return unknown("The trace has no finished end, so later steps may be missing.");
  const gap = evidenceGap(rule, snapshot);
  if (gap !== null) return unknown(gap);
  // Evidence saved before missing tool steps were looked for could certify that a tool was never called.
  if (options.frozenEvidence && readsTools(rule) && snapshot.toolInventory !== "reconciled") {
    return unknown("Saved before Run Phantom checked for missing tool steps. Run this case once more.");
  }
  if (isNewCodeRule(rule)) {
    const { status, reason, actual = null, expected = rule, spanIds = [] } = checkFor(rule.kind).evaluate(rule, snapshot);
    return make(status, reason, actual, expected, spanIds);
  }
  if (rule.kind === "budget") {
    const actual = snapshot.metrics[rule.metric];
    if (actual === null || !Number.isFinite(actual)) return unknown(explainBudget(rule, null));
    return make(actual <= rule.max ? "pass" : "fail", explainBudget(rule, actual), actual, rule.max);
  }
  if (rule.kind === "errors") {
    const actual = snapshot.metrics.errorSpans;
    if (actual === null) return unknown("Run Phantom could not tell whether every step succeeded.");
    return make(actual <= rule.max ? "pass" : "fail", explainErrors(rule.max, actual, snapshot), actual, rule.max, snapshot.tools.filter(tool => tool.error).map(tool => tool.spanId).slice(0, 5));
  }
  // Historical revisions and snapshots can predate tool name validation.
  if (rule.kind === "tools" || rule.kind === "toolCount" || rule.kind === "toolArgument") {
    const names = rule.kind === "tools" ? rule.names : [rule.name];
    if (!names.every(isToolName)) return unknown("A declared tool name is invalid. Save a corrected dataset revision.");
    if (snapshot.toolsComplete && (snapshot.metrics.toolCalls !== snapshot.tools.length || snapshot.tools.some(tool => !isToolName(tool.name)))) {
      return unknown("Some tool steps have no clear name, so this trace's tool calls cannot be checked.");
    }
  }
  if (rule.kind === "toolCount") {
    const result = countAttempts(rule, snapshot);
    return make(result.status, result.reason, result.actual, rule, result.spanIds);
  }
  if (rule.kind === "tools") {
    if (!snapshot.toolsComplete) return unknown("Some tool steps are missing or unreadable in this trace, so its tool calls cannot be checked.");
    const tools = snapshot.tools, names = tools.map((tool) => tool.name);
    let pass: boolean;
    if (rule.operation === "exact" || rule.operation === "unordered" || rule.operation === "allowed") {
      if (rule.operation === "allowed") pass = names.every(name => rule.names.includes(name));
      else {
        pass = sameCalls(names, rule.names);
        if (pass && rule.operation === "exact") {
          if (tools.some(t => t.startedAt === null || t.endedAt === null || t.endedAt < t.startedAt)) {
            return unknown("A tool step has no clear start or end, so the order cannot be checked.");
          }
          const ordered = [...tools].sort((a, b) => a.startedAt! - b.startedAt!);
          if (ordered.some((t, i) => i > 0 && (t.startedAt! < ordered[i-1].endedAt! || t.startedAt === ordered[i-1].startedAt))) {
            return unknown("Some tool calls overlap, so their order is unclear.");
          }
          pass = ordered.every((t, i) => t.name === rule.names[i]);
        }
      }
      return make(pass ? "pass" : "fail", ...explainTools(rule, tools, pass));
    }
    if (rule.operation === "required") pass = rule.names.every((name) => names.includes(name));
    else if (rule.operation === "forbidden") pass = rule.names.every((name) => !names.includes(name));
    else {
      if (tools.some((tool) => tool.startedAt === null || tool.endedAt === null || tool.endedAt < tool.startedAt)) return unknown("A tool step has no clear start or end, so the order cannot be checked.");
      let previousEnd = -Infinity;
      const selected = new Set<string>();
      pass = true;
      for (const name of rule.names) {
        const next = tools.filter((tool) => tool.name === name && !selected.has(tool.spanId) && tool.startedAt! >= previousEnd)
          .sort((a, b) => a.endedAt! - b.endedAt!)[0];
        if (!next) { pass = false; break; }
        selected.add(next.spanId); previousEnd = next.endedAt!;
      }
      if (!pass) {
        const relevant = tools.filter((tool) => rule.names.includes(tool.name));
        if (relevant.some((a, i) => relevant.slice(i + 1).some((b) => a.startedAt! < b.endedAt! && b.startedAt! < a.endedAt!))) {
          return unknown("Some of these tool calls overlap, so their order is unclear.", names);
        }
      }
    }
    return make(pass ? "pass" : "fail", ...explainTools(rule, tools, pass));
  }
  if (rule.kind === "toolArgument") {
    const calls = snapshot.tools.filter((tool) => tool.name === rule.name);
    let unavailable = !snapshot.toolsComplete;
    const observations: Array<{ spanId: string; found: boolean; value: unknown }> = [];
    for (const tool of calls) {
      const evidence = tool.arguments;
      if (evidence?.status !== "available" || evidence.source === null || tool.startedAt === null || tool.endedAt === null || tool.endedAt < tool.startedAt) {
        unavailable = true; continue;
      }
      const serialized = JSON.stringify(evidence.value);
      if (serialized === undefined || UNAVAILABLE_EVIDENCE.test(serialized)) { unavailable = true; continue; }
      const selected = selectPath(evidence.value, rule.path);
      const matches = selected.found && structurallyEqual(selected.value, rule.equals);
      observations.push({ spanId: tool.spanId, found: selected.found, value: selected.value });
      if (rule.match === "any" && matches || rule.match === "all" && !matches) {
        const call = `${shown(rule.name)} call ${calls.indexOf(tool) + 1}`;
        return make(matches ? "pass" : "fail", matches ? `${call} has the expected ${rule.path === "" ? "input" : shown(rule.path)}.` : explainMismatch(`${call} input`, rule.path, selected, rule.equals),
        selected.value, rule.equals, [tool.spanId]);
      }
    }
    if (unavailable) return unknown(snapshot.toolsComplete ? `The input of a call to ${shown(rule.name)} was not captured in full.` : "Some tool steps are missing or unreadable in this trace, so its tool calls cannot be checked.");
    if (!calls.length) return make("fail", `${shown(rule.name)} was never called.`, [], rule.name);
    const pass = rule.match === "all";
    return make(pass ? "pass" : "fail", `${pass ? "Every" : "No"} call to ${shown(rule.name)} has the expected ${rule.path === "" ? "input" : shown(rule.path)}.`, observations,
    rule.equals, observations.map(({ spanId }) => spanId));
  }
  const output = snapshot.output;
  if (!output.complete || output.value === null || UNAVAILABLE_EVIDENCE.test(output.value)) return unknown("No complete response was captured.");
  const spanIds = output.spanId ? [output.spanId] : [];
  if (rule.kind === "output") {
    const pass = rule.operation === "equals" ? output.value === rule.value : rule.operation === "contains" ? output.value.includes(rule.value) : !output.value.includes(rule.value);
    return make(pass ? "pass" : "fail", ({ equals: pass ? "The response is the expected text." : "The response is not the expected text.", contains: pass ? "The response contains the expected text." : "The response does not contain the expected text.",
      notContains: pass ? "The response does not contain the unwanted text." : "The response contains text it must not." })[rule.operation], output.value, rule.value, spanIds);
  }
  let json: unknown;
  try { json = parseUniqueJsonEvidence(output.value); } catch (error) {
    if (error instanceof DuplicateJsonKeyError) return rule.kind === "json"
      ? make("pass", "The response is valid JSON, although a field appears twice.", output.value, "valid JSON", spanIds)
      : unknown("A field appears twice in the response JSON, so its value is unclear.");
    if (error instanceof LossyJsonNumberError) return rule.kind === "json"
      ? make("pass", "The response is valid JSON, although one of its numbers is too long to read exactly.", output.value, "valid JSON", spanIds)
      : unknown("A number in the response JSON is too long to compare exactly.");
    return make("fail", "The response is not valid JSON.", output.value, "valid JSON", spanIds);
  }
  if (rule.kind === "json") return make("pass", "The response is valid JSON.", json, "valid JSON", spanIds);
  const selected = selectPath(json, rule.path);
  if (!selected.found) return make("fail", explainMismatch("Response JSON", rule.path, selected, rule.equals), null, rule.equals, spanIds);
  if (UNAVAILABLE_EVIDENCE.test(JSON.stringify(selected.value))) return unknown("This part of the response is redacted or shortened.");
  const pass = structurallyEqual(selected.value, rule.equals);
  return make(pass ? "pass" : "fail", pass ? `Response JSON${rule.path === "" ? "" : `, ${shown(rule.path)}`} is the expected value.` : explainMismatch("Response JSON", rule.path, selected, rule.equals), selected.value, rule.equals, spanIds);
}
