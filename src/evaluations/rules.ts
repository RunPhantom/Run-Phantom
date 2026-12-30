import { EVALUATION_LIMITS as L, UNAVAILABLE_EVIDENCE, type Rule, type RuleResult, type Snapshot, type Status } from "./protocol";
import { redactText, sanitizeWithReport } from "../verification/serialization";
import { selectPath } from "../verification/state-select";
import { structurallyEqual } from "../verification/predicates";
import { isToolName, parseId } from "./validation";
import { boundJudgeUsage } from "./judge-usage";
import { DuplicateJsonKeyError, LossyJsonNumberError, parseUniqueJsonEvidence } from "./json-evidence";

import { doubtReason, CONTENT_MISSING, noModelCall, mayHaveMoreRuns, recordedTools, stepsConfirmed, toolEvidence } from "./tool-evidence";
import { withholdPass } from "./run-ending";
import { checkToolPath, countAttempts, explainTools } from "./tool-policy";
import { explainBudget, explainErrors, explainMismatch } from "./reasons";
import { notJson } from "./checks/json-in-text";
import { shown } from "./checks/parsing";
import { nearMiss, searchInside, withInnerTexts } from "./checks/text-search";
import { includesAsSeen, oneSpelling } from "./text-pattern";
import { isMasked } from "./tool-response";
import { forbidsText, judgeEveryMessage } from "./checks/absent-text";
import { hidesArgument, holdsMask, isMaskedAt } from "./checks/masks";
import { emptyReplyGap } from "./empty-reply";
import { countedOnce } from "./checks/tool-evidence";
import { addDeclared } from "./snapshot-extras";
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
  if (result.source === "llm" && result.sent === true) out.sent = true;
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

export const UNPROVEN_TOOLS = "The saved run does not show whether a tool step is missing. A run graded on this revision can decide this check.";
export const UNPROVEN_TEXT = "The saved run does not show what the agent wrote before its last reply. A run graded on this revision can decide this check.";
/** Evaluate only declarative local rules. Model rubrics are dispatched by the explicitly opted-in service. */
export function evaluateRule(rule: Rule, snapshot: Snapshot, options: { frozenEvidence?: true } = {}): RuleResult {
  if (rule.kind === "toolInput") addDeclared(snapshot, true);
  return withholdPass(everyMessage(rule, counted(rule, snapshot, options), snapshot, !!options.frozenEvidence), snapshot, options.frozenEvidence);
}
function everyMessage(rule: Rule, result: RuleResult, snapshot: Snapshot, frozen: boolean): RuleResult {
  if (!forbidsText(rule)) return result;
  // Without a tool, a single model call wrote nothing but the reply.
  const single = snapshot.origin === "promptRun" || snapshot.modelCalls === 1 && !snapshot.tools.length;
  if (frozen && !snapshot.earlierText && !single) return result.status === "pass" ? { ...result, status: "inconclusive", score: null, reason: UNPROVEN_TEXT, spanIds: [] } : result;
  const find = rule.kind === "value" && rule.test.is === "notContains" ? ((test) => (text: string) => searchInside(text, test)(test.text))(rule.test)
    : (text: string) => rule.kind === "output" && withInnerTexts(text).some(inner => includesAsSeen(inner, rule.value)) ? "yes" as const : "no" as const;
  const judged = judgeEveryMessage(result, snapshot, find);
  return judged === result ? result : boundRuleResult({ ...result, ...judged, score: judged.status === "pass" ? 1 : judged.status === "fail" ? 0 : null, spanIds: judged.spanIds ?? [], truncated: false, redacted: false });
}
function counted(rule: Rule, snapshot: Snapshot, options: { frozenEvidence?: true }): RuleResult {
  // The newer checks count this way themselves.
  if (rule.kind !== "tools" && rule.kind !== "toolCount" && rule.kind !== "errors" && !(rule.kind === "budget" && rule.metric === "toolCalls")) return decide(rule, snapshot, options);
  const { status, reason, actual = null, expected = rule, spanIds = [], ...rest } = countedOnce((asked: Rule, evidence) => decide(asked, evidence, options))(rule, snapshot);
  return { source: "code", evaluatorVersion: evaluatorVersion(rule), score: null, redacted: false, truncated: false, ...rest, status, reason, actual, expected, spanIds };
}
function decide(rule: Rule, snapshot: Snapshot, options: { frozenEvidence?: true }): RuleResult {
  const make = (status: Status, reason: string, actual: unknown = null, expected: unknown = rule, spanIds: string[] = []): RuleResult =>
    boundRuleResult({ status, source: "code", evaluatorVersion: evaluatorVersion(rule), score: status === "pass" ? 1 : status === "fail" ? 0 : null,
      reason, actual, expected, spanIds, redacted: false, truncated: false });
  const unknown = (reason: string, actual: unknown = null) => make("inconclusive", reason, actual);
  if (rule.kind === "rubric") return unknown("Model rubric requires the opted-in model evaluator");
  if (!snapshot.complete) return unknown("The trace has no finished end, so later steps may be missing.");
  const gap = evidenceGap(rule, snapshot);
  if (gap !== null) return unknown(gap);
  // Evidence saved before missing tool steps were looked for could certify that a tool was never called.
  if (options.frozenEvidence && readsTools(rule) && !stepsConfirmed(snapshot)) {
    // A recorded call stays a fact. Read as if any other tool could be missing, only what the recorded calls prove is left.
    // A masked name can be any tool, an allowed one as well, so it proves nothing.
    const { unrecordedTools: _requested, mentionedNames: _mentioned, responseContentMissing: _silent, ...rest } = snapshot;
    const proven = decide(rule, { ...rest, tools: snapshot.tools.filter(tool => !isMasked(tool.name)), toolsComplete: false, metrics: { ...snapshot.metrics, toolCalls: null } }, {});
    return proven.status === "inconclusive" ? unknown(UNPROVEN_TOOLS) : proven;
  }
  if (isNewCodeRule(rule)) {
    const { status, reason, actual = null, expected = rule, spanIds = [] } = checkFor(rule.kind).evaluate(rule, snapshot);
    return make(status, reason, actual, expected, spanIds);
  }
  if (rule.kind === "budget") {
    const actual = snapshot.metrics[rule.metric];
    const recorded = snapshot.tools.length;
    if (rule.metric === "toolCalls" && actual === null && recorded > rule.max) {
      return make("fail", `Tools were called at least ${recorded} times. The limit is ${rule.max}.`, recorded, rule.max, snapshot.tools.map((tool) => tool.spanId));
    }
    if (actual === null || !Number.isFinite(actual)) return unknown(rule.metric === "toolCalls" && snapshot.responseContentMissing ? `${CONTENT_MISSING}.`
      : rule.metric === "toolCalls" && snapshot.modelCallMissing ? `${noModelCall(recorded > 0, snapshot.otherAgentAsked)}.` : explainBudget(rule, null));
    return make(actual <= rule.max ? "pass" : "fail", explainBudget(rule, actual, snapshot.metrics.costEstimated), actual, rule.max);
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
    const { status, reason } = checkToolPath(rule, snapshot), tools = recordedTools(snapshot);
    if (status === "inconclusive") return make(status, reason, tools.map((tool) => tool.name), rule.names, tools.map((tool) => tool.spanId));
    return make(status, ...explainTools(rule, snapshot, status === "pass"));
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
      if (serialized === undefined || UNAVAILABLE_EVIDENCE.test(serialized) || hidesArgument(snapshot, captured.value, rule.path)) { unavailable = true; continue; }
      const selected = selectPath(captured.value, rule.path);
      const matches = selected.found && structurallyEqual(selected.value, rule.equals);
      observations.push({ spanId: tool.spanId, found: selected.found, value: selected.value });
      if (rule.match === "any" && matches || rule.match === "all" && !matches) {
        const call = `${shown(rule.name)} call ${calls.indexOf(tool) + 1}`;
        return make(matches ? "pass" : "fail", matches ? `${call} has the expected ${rule.path === "" ? "input" : shown(rule.path)}.` : explainMismatch(`${call} input`, rule.path, selected, rule.equals),
        selected.value, rule.equals, [tool.spanId]);
      }
    }
    if (missingCalls) return unknown(`${doubtReason(evidence, [rule.name])}.`);
    if (unavailable) return unknown(`The input of a call to ${shown(rule.name)} was not captured in full.`);
    if (!calls.length) return make("fail", `${shown(rule.name)} was never called.`, [], rule.name);
    const pass = rule.match === "all";
    return make(pass ? "pass" : "fail", `${pass ? "Every" : "No"} call to ${shown(rule.name)} has the expected ${rule.path === "" ? "input" : shown(rule.path)}.`, observations,
    rule.equals, observations.map(({ spanId }) => spanId));
  }
  // Evidence that was saved before masks were looked for has no mark, and a regrade must not read the mask as the reply.
  const output = snapshot.output, unproven = emptyReplyGap(output), masked = output.masked || !!options.frozenEvidence && holdsMask(output.value);
  if (unproven !== null) return unknown(unproven);
  if (!output.complete || output.value === null || UNAVAILABLE_EVIDENCE.test(output.value)) return unknown("No complete response was captured.");
  const spanIds = output.spanId ? [output.spanId] : [];
  if (rule.kind === "output") {
    // Only text that is plainly there decides. A mask can hide the rest.
    const found = rule.operation !== "equals" && withInnerTexts(output.value).some((text) => includesAsSeen(text, rule.value));
    if (masked && !found) return unknown("Part of the response was masked.");
    const pass = rule.operation === "equals" ? oneSpelling(output.value) === oneSpelling(rule.value) : rule.operation === "contains" ? found : !found;
    return make(pass ? "pass" : "fail", ({ equals: pass ? "The response is the expected text." : `The response is not the expected text.${output.value.trim() === rule.value.trim() ? " Only spaces or line breaks at its start or end differ." : ""}`, contains: pass ? "The response contains the expected text." : `The response does not contain the expected text.${nearMiss(output.value, rule.value)}`,
      notContains: pass ? `The response does not contain the unwanted text.${nearMiss(output.value, rule.value)}` : "The response contains text it must not." })[rule.operation], output.value, rule.value, spanIds);
  }
  let json: unknown;
  try { json = parseUniqueJsonEvidence(output.value); } catch (error) {
    if (error instanceof DuplicateJsonKeyError) return rule.kind === "json"
      ? make("pass", "The response is valid JSON, although a field appears twice.", output.value, "valid JSON", spanIds)
      : unknown("A field appears twice in the response JSON, so its value is unclear.");
    if (error instanceof LossyJsonNumberError) return rule.kind === "json"
      ? make("pass", "The response is valid JSON, although one of its numbers is too long to read exactly.", output.value, "valid JSON", spanIds)
      : unknown("A number in the response JSON is too long to compare exactly.");
    return make("fail", notJson(output.value), output.value, "valid JSON", spanIds);
  }
  if (rule.kind === "json") return make("pass", "The response is valid JSON.", json, "valid JSON", spanIds);
  const selected = selectPath(json, rule.path);
  if (masked && (isMaskedAt(json, rule.path) || holdsMask(selected.value))) return unknown("This part of the response was masked.");
  if (!selected.found) return make("fail", explainMismatch("Response JSON", rule.path, selected, rule.equals), null, rule.equals, spanIds);
  if (UNAVAILABLE_EVIDENCE.test(JSON.stringify(selected.value))) return unknown("This part of the response is redacted or shortened.");
  const pass = structurallyEqual(selected.value, rule.equals);
  return make(pass ? "pass" : "fail", pass ? `Response JSON${rule.path === "" ? "" : `, ${shown(rule.path)}`} is the expected value.` : explainMismatch("Response JSON", rule.path, selected, rule.equals), selected.value, rule.equals, spanIds);
}
