import type { Rule } from "./protocol";
import { CHECKS, checkFor, isNewCodeRule } from "./checks";
import { CALLS_WITH_ENTRIES_VERSION } from "./checks/calls";
import { FORBIDDEN_VALUE_VERSION } from "./checks/value";

export const CODE_EVALUATOR_VERSION = "code:2";
export const RUBRIC_EVALUATOR_VERSION = "rubric:2";
export const EVIDENCE_RUBRIC_EVALUATOR_VERSION = "rubric:3";
export const TOOL_ARGUMENT_EVALUATOR_VERSION = "toolargs:3";

/** A text that must not appear is looked for in everything that the agent wrote to its user. Before, only the last reply was read. */
export const FORBIDDEN_TEXT_EVALUATOR_VERSION = "forbidden:1";

/** Calls are counted for each number as for each text. Before, a number left the check undecided. */
const COUNT_BY_VALUE_VERSION = "toolcount:3";

export function evaluatorVersion(rule: Rule): string {
  if (isNewCodeRule(rule)) { const check = checkFor(rule.kind); return check.versionOf?.(rule) ?? check.version; }
  if (rule.kind === "rubric") return rule.evidence || rule.requirements || rule.reasoning || rule.provider === "local" ? EVIDENCE_RUBRIC_EVALUATOR_VERSION : RUBRIC_EVALUATOR_VERSION;
  if (rule.kind === "toolArgument") return TOOL_ARGUMENT_EVALUATOR_VERSION;
  if (rule.kind === "toolCount") return rule.groupBy ? COUNT_BY_VALUE_VERSION : "toolcount:2";
  if (rule.kind === "tools") return "trajectory:2";
  if (rule.kind === "budget" && rule.metric === "toolCalls") return "toolbudget:1";
  if (rule.kind === "output" && rule.operation === "notContains") return FORBIDDEN_TEXT_EVALUATOR_VERSION;
  if (rule.kind === "jsonPath") return "jsonpath:1";
  return CODE_EVALUATOR_VERSION;
}

/** Every version that a saved result can carry. The app, the report and the command refuse any other. */
export const KNOWN_EVALUATOR_VERSIONS: Readonly<Record<"code" | "llm", ReadonlySet<string>>> = {
  code: new Set(["code:1", CODE_EVALUATOR_VERSION, "toolargs:1", "toolargs:2", TOOL_ARGUMENT_EVALUATOR_VERSION, "toolcount:1", "toolcount:2", COUNT_BY_VALUE_VERSION, "toolbudget:1", "trajectory:1", "trajectory:2", "jsonpath:1", FORBIDDEN_TEXT_EVALUATOR_VERSION, "calls:1", CALLS_WITH_ENTRIES_VERSION, FORBIDDEN_VALUE_VERSION, "limit:1", "value:1", "shape:1", ...Object.values(CHECKS).map(check => check.version)]),
  llm: new Set(["rubric:1", RUBRIC_EVALUATOR_VERSION, EVIDENCE_RUBRIC_EVALUATOR_VERSION]),
};
/** For saved results, where an old record may name the wrong source. The version alone says how the verdict was made. */
export const isSavedVersionKnown = ({ evaluatorVersion: version }: { evaluatorVersion: string }): boolean => KNOWN_EVALUATOR_VERSIONS.code.has(version) || KNOWN_EVALUATOR_VERSIONS.llm.has(version);
export const isKnownVersion = ({ source, evaluatorVersion: version }: { source: unknown; evaluatorVersion: string }): boolean =>
  (source === "code" || source === "llm") && KNOWN_EVALUATOR_VERSIONS[source].has(version);
