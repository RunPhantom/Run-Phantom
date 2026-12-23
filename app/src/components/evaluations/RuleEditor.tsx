import { fieldClassName } from "../ui/input";
import type { Rule } from "../../api/evaluations";
import type { NewCodeRule, RubricRule } from "../../../../src/evaluations/protocol";
import { checkFor, isNewCodeRule } from "../../../../src/evaluations/checks";
import { DuplicateJsonKeyError, LossyJsonNumberError, parseUniqueJsonEvidence } from "../../../../src/evaluations/json-evidence";
import { rubricLabel } from "./rule-forms/rubric";

export const textareaClass = `${fieldClassName} min-h-20 resize-y py-2 leading-5`;
/** A check as shared projects edit it. They do not support the kinds that have their own form in the case editor. */
export interface RuleDraft { kind: Exclude<Rule["kind"], NewCodeRule["kind"]>; operation: string; value: string; path: string; expected: string; names: string; name: string; match: "any" | "all"; metric: Extract<Rule, { kind: "budget" }>["metric"]; max: string; provider: RubricRule["provider"]; model: string; rubric: string; threshold: string }
export function emptyRule(): RuleDraft { return { kind: "output", operation: "equals", value: "", path: "", expected: "null", names: "", name: "", match: "all", metric: "totalTokens", max: "0", provider: "openai", model: "", rubric: "", threshold: "0.8" }; }
export function buildRule(draft: RuleDraft): Rule {
  const number = (text: string, label: string) => { const value = Number(text); if (!text.trim() || !Number.isFinite(value) || value < 0) throw new Error(`${label} must be a non-negative number.`); return value; };
  const expected = () => {
    try { return parseUniqueJsonEvidence(draft.expected); }
    catch (error) {
      if (error instanceof LossyJsonNumberError || error instanceof DuplicateJsonKeyError) throw error;
      throw new Error("Expected JSON value is invalid.");
    }
  };
  switch (draft.kind) {
    case "output": if (draft.operation !== "equals" && !draft.value) throw new Error("Contains checks require nonempty expected text."); return { kind: "output", operation: draft.operation as "equals" | "contains" | "notContains", value: draft.value };
    case "json": return { kind: "json" };
    case "jsonPath": return { kind: "jsonPath", path: draft.path.trim(), equals: expected() };
    case "tools": { const names = draft.names.split("\n").map(name => name.trim()).filter(Boolean); if (!names.length) throw new Error("Enter at least one tool name."); return { kind: "tools", operation: draft.operation as Extract<Rule, { kind: "tools" }>["operation"], names }; }
    case "toolCount": {
      const max = number(draft.max, "Maximum attempts");
      if (!draft.name.trim()) throw new Error("Enter the tool name.");
      if (!Number.isInteger(max) || max > 200) throw new Error("Enter a whole number from 0 to 200.");
      return { kind: "toolCount", name: draft.name.trim(), groupBy: draft.path.trim(), max };
    }
    case "toolArgument": {
      if (!draft.name.trim()) throw new Error("Enter the tool name.");
      return { kind: "toolArgument", name: draft.name.trim(), path: draft.path.trim(), equals: expected(), match: draft.match };
    }
    case "budget": return { kind: "budget", metric: draft.metric, max: number(draft.max, "Maximum") };
    case "errors": { const max = number(draft.max, "Maximum errors"); if (!Number.isInteger(max)) throw new Error("Maximum errors must be a whole number."); return { kind: "errors", max }; }
    case "rubric": { const threshold = number(draft.threshold, "Passing score"); if (threshold > 1) throw new Error("Passing score must be from 0 to 1."); if (!draft.model.trim() || !draft.rubric.trim()) throw new Error("Model and rubric are required."); return { kind: "rubric", provider: draft.provider, model: draft.model.trim(), rubric: draft.rubric, threshold }; }
  }
}
export function ruleLabel(rule: Rule): string {
  if (isNewCodeRule(rule)) return checkFor(rule.kind).label(rule);
  switch (rule.kind) {
    case "output": return `Output ${rule.operation === "equals" ? "equals" : rule.operation === "contains" ? "contains" : "does not contain"} ${JSON.stringify(rule.value)}`;
    case "json": return "Output is valid JSON";
    case "jsonPath": return `JSON ${rule.path || "root"} equals ${JSON.stringify(rule.equals)}`;
    case "toolCount": return `${rule.name} attempts${rule.groupBy ? " per " + rule.groupBy : ""} ≤ ${rule.max}`;
    case "tools": return `${({ sequence: "Ordered tools", required: "Required tools", forbidden: "Forbidden tools", exact: "Exact path", unordered: "Same calls in any order", allowed: "Only allowed tools" })[rule.operation]}: ${rule.names.join(", ")}`;
    case "toolArgument": return `${rule.match === "all" ? "Every" : "At least one"} ${rule.name} call: argument ${rule.path || "root"} equals ${JSON.stringify(rule.equals)}`;
    case "budget": return `${({ inputTokens: "Input tokens", outputTokens: "Output tokens", totalTokens: "Total tokens", durationMs: "Duration (ms)", costUsd: "Reported cost (USD)", toolCalls: "Recorded tool calls" })[rule.metric]} ≤ ${rule.max}`;
    case "errors": return `Recorded error spans ≤ ${rule.max}`;
    case "rubric": return rubricLabel(rule);
  }
}
