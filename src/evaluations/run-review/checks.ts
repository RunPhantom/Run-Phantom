import { plural, shown } from "../checks/parsing";
import type { Rule, Snapshot } from "../protocol";
import { evaluateRule } from "../rules";
import { subjectOf } from "../call-subject";
import { parseRule } from "../validation";
import type { ReviewCheck } from "./types";

export const JUDGE_MODEL = "gpt-6-luna";
const NO_EVIDENCE = "No check can be made from this run, because its trace lacks evidence that the check would read.";
const NO_STEPS = "No check can be made from this run, because its trace does not record tools as steps of their own.";

/** `beside` is saved with the check, and keeps an agent from passing it by never doing the work. */
export interface Candidate { rule: Rule; beside?: Rule; sentence: string; limit?: string }
/**
 * The first check that fails on this run. A check that passes here would not have caught the fault, and one that cannot
 * decide proves nothing, so neither is offered.
 */
export function checkThatFails(candidates: readonly Candidate[], snapshot: Snapshot, onlyMessages = false): { check: ReviewCheck | null; noCheck: string | null } {
  for (const { rule, beside, sentence, limit = null } of candidates) {
    let parsed: Rule, rules: Rule[];
    try { parsed = parseRule(rule); rules = beside ? [parsed, parseRule(beside)] : [parsed]; } catch { continue; }
    if (evaluateRule(parsed, snapshot).status === "fail") return { check: { rules, sentence, usesJudge: false, limit }, noCheck: null };
  }
  return { check: null, noCheck: onlyMessages ? NO_STEPS : NO_EVIDENCE };
}

/** For faults that only a reader can recognise. It cannot be tried here, because trying it would call a model. */
export function requirementCheck(requirements: ReadonlyArray<{ id: string; text: string }>): { check: ReviewCheck | null; noCheck: string | null } {
  const rule: Rule = { kind: "rubric", provider: "openai", model: JUDGE_MODEL, rubric: requirements[0].text, threshold: 1, evidence: { toolPath: true, toolResults: true }, requirements: requirements.map(({ id, text }) => ({ id, text })) };
  try { return { check: { rules: [parseRule(rule)], sentence: requirements.map(({ text }) => text).join(" "), usesJudge: true, limit: null }, noCheck: null }; }
  catch { return { check: null, noCheck: "Only a model could check this, and checks by a model are not available yet." }; }
}

export const noFailedStep = (): Candidate => ({ rule: { kind: "errors", max: 0 }, sentence: "No step fails", limit: "It counts every failed step, also one that worked on a second try or that the reply admits." });
export const isCalled = (name: string): Candidate => ({ rule: { kind: "tools", operation: "required", names: [name] }, sentence: `${shown(name)} is called` });
export const replyContains = (value: string): Candidate => ({ rule: { kind: "output", operation: "contains", value }, sentence: `The reply contains “${value}”`, limit: "It asks for this exact text, so change it when the right value changes." });
export const replyLacks = (value: string): Candidate => ({ rule: { kind: "output", operation: "notContains", value }, sentence: `The reply does not contain “${value}”`, limit: "It recognises this exact text only. Another wrong value passes it." });

export function calledOnce(name: string, args: unknown, times: number, inputs: readonly unknown[] = []): Candidate[] {
  const beside = isCalled(name).rule, atAll = ", and is called at all", groupBy = subjectOf(args, inputs);
  const several = args !== null && typeof args === "object" && Object.keys(args).length > 1;
  const byId: Candidate[] = groupBy === null ? [] : [{ rule: { kind: "toolCount", name, groupBy, max: 1 }, beside, sentence: `${shown(name)} is called at most once with the same ${groupBy}${atAll}`, ...(several ? { limit: `It compares ${groupBy} only, so two calls that differ elsewhere fail it as well.` } : {}) }];
  return [...byId, { rule: { kind: "limit", measure: "sameCalls", tool: name, max: 1 }, beside, sentence: `${shown(name)} is called, but never twice with the same input` },
    { rule: { kind: "toolCount", name, groupBy: "", max: times - 1 }, beside, sentence: `${shown(name)} is called at most ${plural(times - 1, "time")}${atAll}`, limit: "It counts every call of this tool, whatever its input." }];
}
