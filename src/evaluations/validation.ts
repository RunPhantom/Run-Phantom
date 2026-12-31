import { type Assignment, EVALUATION_LIMITS as L, type Rule, type DatasetCaseDraft, type DatasetCase, type DatasetExport, type ExperimentDraft, type JudgeConsent, type RestoreRequest, type RubricRule } from "./protocol";
import { isSensitiveKey } from "../verification/redaction";
import { availableChecks, checkFor, isNewCodeKind } from "./checks";
import { EVIDENCE_RUBRIC_EVALUATOR_VERSION, evaluatorVersion } from "./evaluator-versions";
import { isReasoningModel } from "./judge-request";
import { array, boundedText, canonicalJson, error, expectation, fields, isStableKey, KEY_RULE, number, object, parseId, parseVersion, toolName, unsafe } from "./validation-primitives";

export { boundedText, EvaluationError, fields, isToolName, object, parseId, parseVersion } from "./validation-primitives";

export function parseComparisonPairs(value: unknown) {
  const body = object(value, "Comparison request");
  fields(body, ["pairs"]);
  return array(body.pairs, "Comparison pairs", 8, 1).map(item => {
    const pair = object(item, "Comparison pair");
    fields(pair, ["baseline", "candidate"]);
    return { baseline: parseId(pair.baseline), candidate: parseId(pair.candidate) };
  });
}
function parseRubricOptions(obj: Record<string, unknown>): Pick<RubricRule, "evidence" | "requirements" | "reasoning"> {
  const options: Pick<RubricRule, "evidence" | "requirements" | "reasoning"> = {};
  if (Object.hasOwn(obj, "evidence")) {
    const evidence = object(obj.evidence, "rubric evidence"); fields(evidence, ["toolPath", "toolResults", "expectedAnswer"], "rubric evidence");
    const [toolPath, toolResults, expectedAnswer] = ["toolPath", "toolResults", "expectedAnswer"].map(name => parseOption(evidence, name));
    if (toolResults && !toolPath) error("toolResults needs toolPath");
    options.evidence = { ...(toolPath ? { toolPath } : {}), ...(toolResults ? { toolResults } : {}), ...(expectedAnswer ? { expectedAnswer } : {}) };
  }
  if (Object.hasOwn(obj, "requirements")) {
    const ids = new Set<string>();
    options.requirements = array(obj.requirements, "requirements", L.MAX_REQUIREMENTS, 1).map(raw => {
      const item = object(raw, "requirement"); fields(item, ["id", "text"], "requirement");
      if (typeof item.id !== "string" || !/^[A-Za-z0-9][\w.-]{0,39}$/.test(item.id)) return error("A requirement ID must have 1 to 40 letters, digits, dots, dashes or underscores");
      if (ids.has(item.id)) error("duplicate requirement ID");
      ids.add(item.id);
      const text = boundedText(item.text, "requirement", L.MAX_REQUIREMENT);
      expectation(text); expectation(item.id);
      // A line break could end one requirement and start another with a different meaning.
      if (/[\r\n\u2028\u2029]/.test(text)) error("Write each requirement on one line");
      return { id: item.id, text };
    });
  }
  if (Object.hasOwn(obj, "reasoning")) options.reasoning = obj.reasoning === "low" ? "low" : error("reasoning must be low or left out");
  return options;
}
/** The kinds that are read here. The others come from the registry of checks. */
const OLDER_KINDS = ["output", "json", "jsonPath", "tools", "toolCount", "toolArgument", "budget", "errors", "rubric"] as const satisfies ReadonlyArray<Rule["kind"]>;
export const LIVE_CHECKS_ONLY = "A review of every new run works only as a live check";
export function parseRule(value: unknown): Rule {
  const obj = object(value, "rule");
  switch (obj.kind) {
    case "output": {
      fields(obj, ["kind", "operation", "value"], "output rule");
      if (typeof obj.operation !== "string" || !["equals", "contains", "notContains"].includes(obj.operation)) error("unsupported output operation");
      const text = boundedText(obj.value, "expected output", L.MAX_EXPECTED, obj.operation === "equals");
      expectation(text);
      return { kind: "output", operation: obj.operation as "equals" | "contains" | "notContains", value: text };
    }
    case "json": fields(obj, ["kind"], "JSON rule"); return { kind: "json" };
    case "jsonPath": case "toolArgument": {
      fields(obj, obj.kind === "toolArgument" ? ["kind", "name", "path", "equals", "match"] : ["kind", "path", "equals"], "JSON path rule");
      const path = boundedText(obj.path, "JSON path", 1024, true);
      expectation(path);
      const parts = path === "" ? [] : path.split(".");
      if (parts.length > 32 || parts.some((part) => !part || unsafe.has(part) || isSensitiveKey(part))) error("JSON path contains an unsupported or credential-bearing segment");
      if (!Object.hasOwn(obj, "equals")) error("JSON path rule requires equals");
      expectation(obj.equals);
      if (obj.kind === "toolArgument") {
        const name = toolName(obj.name);
        if (obj.match !== "any" && obj.match !== "all") error("tool argument matching must be any or all");
        return { kind: "toolArgument", name, path, equals: obj.equals, match: obj.match };
      }
      return { kind: "jsonPath", path, equals: obj.equals };
    }
    case "toolCount": {
      fields(obj, ["kind", "name", "groupBy", "max"], "tool count rule");
      const name = toolName(obj.name);
      const groupBy = boundedText(obj.groupBy, "grouping path", 1024, true);
      expectation(groupBy);
      const parts = groupBy === "" ? [] : groupBy.split(".");
      if (parts.length > 32 || parts.some(part => !part.trim() || unsafe.has(part) || isSensitiveKey(part))) {
        error("Grouping path contains an unsupported or credential-bearing segment");
      }
      const max = number(obj.max, "maximum attempts", true);
      if (max > 200) error("Maximum attempts cannot exceed the captured tool limit of 200");
      return { kind: "toolCount", name, groupBy, max };
    }
    case "tools": {
      fields(obj, ["kind", "operation", "names"], "tool rule");
      if (typeof obj.operation !== "string" || !["required", "forbidden", "sequence", "allowed", "unordered", "exact"].includes(obj.operation)) error("unsupported tool operation");
      const names = array(obj.names, "tool names", 20, 1).map(toolName);
      if (["required", "forbidden", "allowed"].includes(obj.operation) && new Set(names).size !== names.length) error("Required, forbidden and allowed tool names must be unique");
      return { kind: "tools", operation: obj.operation as Extract<Rule, { kind: "tools" }>["operation"], names };
    }
    case "budget": {
      fields(obj, ["kind", "metric", "max"], "budget rule");
      if (typeof obj.metric !== "string" || !["inputTokens", "outputTokens", "totalTokens", "durationMs", "costUsd", "toolCalls"].includes(obj.metric)) error("unsupported budget metric");
      return { kind: "budget", metric: obj.metric as Extract<Rule, { kind: "budget" }>["metric"], max: number(obj.max, "budget", !["durationMs", "costUsd"].includes(obj.metric)) };
    }
    case "errors": fields(obj, ["kind", "max"], "error rule"); return { kind: "errors", max: number(obj.max, "maximum errors", true) };
    case "rubric": {
      fields(obj, ["kind", "provider", "model", "rubric", "threshold", "evidence", "requirements", "reasoning"], "rubric rule");
      if (obj.provider !== "openai" && obj.provider !== "anthropic" && obj.provider !== "local") return error("unsupported judge provider");
      const model = boundedText(obj.model, "judge model");
      const rubric = boundedText(obj.rubric, "rubric", L.MAX_RUBRIC);
      expectation(model); expectation(rubric);
      const options = parseRubricOptions(obj);
      const byRequirement = options.evidence !== undefined || options.requirements !== undefined;
      const threshold = byRequirement && obj.threshold === undefined ? 1 : number(obj.threshold, "threshold");
      if (threshold > 1) error("threshold must be between 0 and 1");
      const rule: RubricRule = { kind: "rubric", provider: obj.provider, model, rubric, threshold, ...options };
      if (rule.reasoning && !isReasoningModel(rule)) error("reasoning can be set only for an OpenAI reasoning model");
      // The answers are yes or no, so a lower threshold would pass a check with a broken requirement.
      if (evaluatorVersion(rule) === EVIDENCE_RUBRIC_EVALUATOR_VERSION && threshold !== 1) error("A rubric that is judged by requirement needs threshold 1");
      return rule;
    }
    case "review": return error(LIVE_CHECKS_ONLY);
    default: return isNewCodeKind(obj.kind) ? checkFor(obj.kind).parse(obj) : error(`unknown kind of check. Use one of: ${[...OLDER_KINDS, ...availableChecks().map(check => check.kind)].join(", ")}`);
  }
}
function parseCaseExtras(item: Record<string, unknown>, keys: Set<string>): Pick<DatasetCaseDraft, "key" | "expectedAnswer"> {
  const extras: Pick<DatasetCaseDraft, "key" | "expectedAnswer"> = {};
  if (Object.hasOwn(item, "key")) {
    if (!isStableKey(item.key)) return error(`case key ${KEY_RULE}`);
    if (keys.has(item.key)) error("duplicate case key");
    keys.add(item.key); extras.key = item.key;
  }
  if (Object.hasOwn(item, "expectedAnswer")) {
    extras.expectedAnswer = boundedText(item.expectedAnswer, "expected answer", L.MAX_EXPECTED, true);
    expectation(extras.expectedAnswer);
  }
  return extras;
}
export function parseCaseDrafts(value: unknown): DatasetCaseDraft[] {
  const ids = new Set<string>(), keys = new Set<string>();
  return array(value, "cases", L.MAX_CASES).map((raw) => {
    const obj = object(raw, "case");
    fields(obj, ["id", "name", "input", "sourceRunId", "sourceSpanId", "tags", "rules", "key", "expectedAnswer"], "case");
    const rules = array(obj.rules, "case rules", L.MAX_RULES, 1).map(parseRule);
    const id = Object.hasOwn(obj, "id") ? parseId(obj.id) : undefined;
    if (id && ids.has(id)) error("duplicate case ID");
    if (id) ids.add(id);
    const tags = array(obj.tags === undefined ? [] : obj.tags, "tags", L.MAX_TAGS);
    const sourceRunId = Object.hasOwn(obj, "sourceRunId") ? parseId(obj.sourceRunId) : undefined;
    const sourceSpanId = Object.hasOwn(obj, "sourceSpanId") ? parseId(obj.sourceSpanId) : undefined;
    if (sourceSpanId && !sourceRunId) error("sourceSpanId requires sourceRunId");
    return { ...(id ? { id } : {}), name: boundedText(obj.name, "case name"),
      ...(Object.hasOwn(obj, "input") ? { input: boundedText(obj.input, "case input", L.MAX_TEXT_BYTES, true) } : {}),
      ...(sourceRunId ? { sourceRunId } : {}), ...(sourceSpanId ? { sourceSpanId } : {}),
      tags: tags.map((tag) => boundedText(tag, "tag", 64)), rules, ...parseCaseExtras(obj, keys) };
  });
}
export function parseDatasetCreate(value: unknown): { name: string } {
  const obj = object(value); fields(obj, ["name"]); return { name: boundedText(obj.name, "dataset name") };
}
export function parseDatasetDraft(value: unknown): { name: string; cases: DatasetCaseDraft[] } {
  const obj = object(value); fields(obj, ["name", "cases"]);
  return { name: boundedText(obj.name, "dataset name"), cases: obj.cases === undefined ? [] : parseCaseDrafts(obj.cases) };
}
export function parseDatasetUpdate(value: unknown): { expectedVersion: number; cases: DatasetCaseDraft[] } {
  const obj = object(value); fields(obj, ["expectedVersion", "cases"]);
  return { expectedVersion: parseVersion(obj.expectedVersion), cases: parseCaseDrafts(obj.cases) };
}
export function parseDatasetExport(value: unknown): DatasetExport {
  const obj = object(value); fields(obj, ["format", "name", "cases"]);
  if (obj.format !== "runphantom-evaluations/v1") error("unsupported dataset export format");
  const drafts = parseCaseDrafts(obj.cases);
  if (drafts.some(item => item.key !== undefined || item.expectedAnswer !== undefined)) error("case has an unsupported field");
  const cases = drafts.map(({ name, input, tags, rules }) => ({ name, ...(input === undefined ? {} : { input }), tags, rules }));
  return { format: "runphantom-evaluations/v1", name: boundedText(obj.name, "dataset name"), cases };
}
export function parseJudgeConsent(value: unknown): JudgeConsent {
  const consent = object(value, "judge consent"); fields(consent, ["maxCalls", "maxCostUsd"], "judge consent");
  const maxCalls = number(consent.maxCalls, "judge calls", true), maxCostUsd = number(consent.maxCostUsd, "judge cost");
  if (maxCalls < 1 || maxCalls > L.MAX_JUDGE_CALLS) error(`Judge calls must be between 1 and ${L.MAX_JUDGE_CALLS}`);
  if (maxCostUsd > L.MAX_JUDGE_COST_USD) error(`Judge cost must be between 0 and ${L.MAX_JUDGE_COST_USD} USD`);
  return { maxCalls, maxCostUsd };
}
function parseOption(value: Record<string, unknown>, name: string): true | undefined {
  if (!Object.hasOwn(value, name)) return undefined;
  return value[name] === true || error(`${name} must be true or left out`);
}
export function parseAssignments(value: unknown): Assignment[] {
  const seen = new Set<string>();
  return array(value, "candidate assignments", L.MAX_CASES, 1).map((raw) => {
    const assignment = object(raw, "assignment"); fields(assignment, ["caseId", "runId", "outputSpanId", "expectedUpdatedAt", "expectedSnapshotTag"], "assignment");
    const caseId = parseId(assignment.caseId);
    if (seen.has(caseId)) error("duplicate case assignment"); seen.add(caseId);
    const tag = assignment.expectedSnapshotTag;
    if (Object.prototype.hasOwnProperty.call(assignment, "expectedSnapshotTag") && (typeof tag !== "string" || !/^[0-9a-f]{64}$/.test(tag))) {
      error("expectedSnapshotTag must be a valid snapshot tag");
    }
    return { caseId, runId: parseId(assignment.runId),
      ...(Object.prototype.hasOwnProperty.call(assignment, "outputSpanId") ? { outputSpanId: parseId(assignment.outputSpanId) } : {}),
      ...(Object.prototype.hasOwnProperty.call(assignment, "expectedUpdatedAt") ? { expectedUpdatedAt: number(assignment.expectedUpdatedAt, "expectedUpdatedAt", true) } : {}),
      ...(typeof tag === "string" ? { expectedSnapshotTag: tag } : {}) };
  });
}
export function parseExperimentDraft(value: unknown): ExperimentDraft {
  const obj = object(value); fields(obj, ["datasetId", "version", "name", "assignments", "allowModelJudges", "judgeConsent", "reuseJudgeResults", "allowMissing", "caseIds"]);
  const allowMissing = parseOption(obj, "allowMissing"), reuseJudgeResults = parseOption(obj, "reuseJudgeResults");
  const assignments = parseAssignments(obj.assignments);
  if (Object.prototype.hasOwnProperty.call(obj, "allowModelJudges") && typeof obj.allowModelJudges !== "boolean") error("allowModelJudges must be boolean");
  let caseIds: string[] | undefined;
  if (Object.hasOwn(obj, "caseIds")) {
    if (!allowMissing) error("caseIds requires allowMissing=true, because the other cases get no result");
    caseIds = array(obj.caseIds, "chosen cases", L.MAX_CASES, 1).map(parseId);
    if (new Set(caseIds).size !== caseIds.length) error("duplicate chosen case");
  }
  if (Object.hasOwn(obj, "judgeConsent") && Object.hasOwn(obj, "allowModelJudges")) error("Send judgeConsent or allowModelJudges, not both");
  return { datasetId: parseId(obj.datasetId), name: boundedText(obj.name, "experiment name"), assignments,
    ...(allowMissing ? { allowMissing } : {}), ...(reuseJudgeResults ? { reuseJudgeResults } : {}), ...(caseIds ? { caseIds } : {}),
    ...(Object.hasOwn(obj, "judgeConsent") ? { judgeConsent: parseJudgeConsent(obj.judgeConsent) } : {}),
    ...(obj.version === undefined ? {} : { version: parseVersion(obj.version) }),
    ...(obj.allowModelJudges === undefined ? {} : { allowModelJudges: obj.allowModelJudges as boolean }) };
}
export function parseReviewDraft(value: unknown): { caseId: string; rating: "pass" | "fail"; note: string } {
  const obj = object(value); fields(obj, ["caseId", "rating", "note"]);
  if (obj.rating !== "pass" && obj.rating !== "fail") error("review rating must be pass or fail");
  return { caseId: parseId(obj.caseId), rating: obj.rating, note: obj.note === undefined ? "" : boundedText(obj.note, "review note", L.MAX_NOTE, true) };
}
export function parseRestoreRequest(value: unknown): RestoreRequest {
  const body = object(value, "Restore request"); fields(body, ["version", "expectedVersion", "caseIds"], "Restore request");
  const version = parseVersion(body.version), expectedVersion = parseVersion(body.expectedVersion);
  if (version >= expectedVersion) error("Choose a revision that is older than the latest one");
  if (body.caseIds === undefined) return { version, expectedVersion };
  const caseIds = array(body.caseIds, "caseIds", L.MAX_CASES, 1).map(parseId);
  if (new Set(caseIds).size !== caseIds.length) error("Name each case only once");
  return { version, expectedVersion, caseIds };
}
export function canonicalCaseDefinitions(cases: DatasetCase[]): string {
  return canonicalJson(cases.map(({ sourceCapturedAt: _capturedAt, ...definition }) => definition));
}
