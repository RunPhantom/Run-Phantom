import { useState } from "react";
import type { RubricRule } from "../../../../../src/evaluations/protocol";
import type { RuleFormProps } from "./form";
import { RubricForm } from "./rubric";

/** The judge form inside the case editor. It keeps the passing score as text while someone types it. */
export function JudgeForm({ rule: given, onChange, facts }: RuleFormProps) {
  const { kind, threshold, ...draft } = given as RubricRule, [text, setText] = useState(String(threshold));
  const typed = text.trim() ? Number(text) : NaN;
  return <RubricForm draft={{ ...draft, threshold: Object.is(typed, threshold) ? text : String(threshold) }} source={facts.snapshot} expectedAnswer={facts.expectedAnswer}
    onChange={({ threshold: next, ...changed }) => { setText(next); onChange({ kind, ...changed, threshold: next.trim() ? Number(next) : NaN }); }} />;
}
