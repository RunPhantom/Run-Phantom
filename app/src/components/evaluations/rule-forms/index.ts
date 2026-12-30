import type { ComponentType } from "react";
import type { NewCodeRule, Rule } from "../../../../../src/evaluations/protocol";
import { callsForm } from "./calls";
import type { RuleForm, RuleFormProps } from "./form";
import { JudgeForm } from "./judge";
import { limitForm } from "./limit";
import { reportedForm } from "./reported";
import { shapeForm } from "./shape";
import { toolInputForm } from "./tool-input";
import { CountForm, ToolsForm } from "./tools";
import { valueForm } from "./value";

export const RULE_FORMS: { readonly [K in NewCodeRule["kind"]]: RuleForm<K> } = {
  calls: callsForm, value: valueForm, shape: shapeForm, limit: limitForm, toolInput: toolInputForm, reported: reportedForm,
};
/** The form for an expanded rule. A check for valid JSON has nothing to fill in. */
export function formFor(rule: Rule): ComponentType<RuleFormProps> | null {
  switch (rule.kind) {
    case "tools": return ToolsForm;
    case "toolCount": return CountForm;
    case "budget": case "errors": return limitForm.Form;
    case "rubric": return JudgeForm;
    case "json": return null;
    case "output": case "jsonPath": case "toolArgument": return valueForm.Form;
    default: return RULE_FORMS[rule.kind].Form;
  }
}
