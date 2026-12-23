import { plural, shown } from "../checks/parsing";
import type { Rule, Snapshot } from "../protocol";
import { evaluateRule } from "../rules";
import { parseRule } from "../validation";
import type { ReviewCheck } from "./types";

export const JUDGE_MODEL = "gpt-6-luna";
const NO_EVIDENCE = "No check can be made from this run, because its trace lacks evidence that the check would read.";
const NO_STEPS = "No check can be made from this run, because its trace does not record tools as steps of their own.";

export interface Candidate { rule: Rule; sentence: string }
/**
 * The first check that fails on this run. A check that passes here would not have caught the fault, and one that cannot
 * decide proves nothing, so neither is offered.
 */
export function checkThatFails(candidates: readonly Candidate[], snapshot: Snapshot, onlyMessages = false): { check: ReviewCheck | null; noCheck: string | null } {
  for (const { rule, sentence } of candidates) {
    let parsed: Rule;
    try { parsed = parseRule(rule); } catch { continue; }
    if (evaluateRule(parsed, snapshot).status === "fail") return { check: { rules: [parsed], sentence, usesJudge: false }, noCheck: null };
  }
  return { check: null, noCheck: onlyMessages ? NO_STEPS : NO_EVIDENCE };
}

/** For faults that only a reader can recognise. It cannot be tried here, because trying it would call a model. */
export function requirementCheck(id: string, text: string, model = JUDGE_MODEL, unavailable = NO_EVIDENCE): { check: ReviewCheck | null; noCheck: string | null } {
  const rule: Rule = { kind: "rubric", provider: "openai", model, rubric: text, threshold: 1, evidence: { toolPath: true, toolResults: true }, requirements: [{ id, text }] };
  try { return { check: { rules: [parseRule(rule)], sentence: text, usesJudge: true }, noCheck: null }; }
  catch { return { check: null, noCheck: unavailable }; }
}

export const noFailedStep = (): Candidate => ({ rule: { kind: "errors", max: 0 }, sentence: "No step fails" });
export const isCalled = (name: string): Candidate => ({ rule: { kind: "tools", operation: "required", names: [name] }, sentence: `${shown(name)} is called` });
export const replyContains = (value: string): Candidate => ({ rule: { kind: "output", operation: "contains", value }, sentence: `The reply contains “${value}”` });
export const replyLacks = (value: string): Candidate => ({ rule: { kind: "output", operation: "notContains", value }, sentence: `The reply does not contain “${value}”` });
export const resultIs = (tool: string, path: string, value: unknown): Candidate => ({ rule: { kind: "value", from: { in: "toolResult", tool, path, calls: "every" }, test: { is: "equals", value } }, sentence: `${shown(tool)} always returns ${path} as ${JSON.stringify(value)}` });

function textPaths(value: unknown, path = ""): string[] {
  if (typeof value === "string") return path && value.trim() ? [path] : [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const found = Object.entries(value).flatMap(([key, item]) => key && !key.includes(".") ? textPaths(item, path ? `${path}.${key}` : key) : []);
  // A repeat with the same ID is a repeat of the same work, so an ID describes it best.
  return [...found.filter(item => /id$/i.test(item)), ...found.filter(item => !/id$/i.test(item))];
}
export function calledOnce(name: string, args: unknown, times: number): Candidate[] {
  return [...textPaths(args).map((groupBy): Candidate => ({ rule: { kind: "toolCount", name, groupBy, max: 1 }, sentence: `${shown(name)} is called at most once with the same ${groupBy}` })),
    { rule: { kind: "toolCount", name, groupBy: "", max: times - 1 }, sentence: `${shown(name)} is called at most ${plural(times - 1, "time")}` }];
}
