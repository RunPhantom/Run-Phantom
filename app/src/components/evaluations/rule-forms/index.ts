import type { NewCodeRule } from "../../../../../src/evaluations/protocol";
import { PENDING_CHECKS } from "../../../../../src/evaluations/checks";
import { callsForm } from "./calls";
import type { RuleForm } from "./form";
import { limitForm } from "./limit";
import { reportedForm } from "./reported";
import { shapeForm } from "./shape";
import { valueForm } from "./value";

export const RULE_FORMS: { readonly [K in NewCodeRule["kind"]]: RuleForm } = {
  calls: callsForm, value: valueForm, shape: shapeForm, limit: limitForm, reported: reportedForm,
};
export const pickableForms = (): RuleForm[] => Object.values(RULE_FORMS).filter(form => form.ready && form.create !== null && !PENDING_CHECKS.has(form.kind));
