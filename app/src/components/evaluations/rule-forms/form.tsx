import type { ComponentType } from "react";
import type { NewCodeRule } from "../../../../../src/evaluations/protocol";
import { checkFor } from "../../../../../src/evaluations/checks";

export interface RuleFormProps { rule: NewCodeRule; onChange: (rule: NewCodeRule) => void }
export interface RuleForm {
  kind: NewCodeRule["kind"]; title: string;
  /** False until the form can edit its rule. The picker offers only forms that are ready and can be saved. */
  ready: boolean;
  /** A new rule, or null while the form is not ready. */
  create: (() => NewCodeRule) | null;
  Form: ComponentType<RuleFormProps>;
}

/** Shows a rule that this version can read but not edit, and leaves it unchanged. */
export function ReadOnlyRule({ rule }: RuleFormProps) {
  return <p className="text-xs text-[color:var(--rp-ink-soft)]">{checkFor(rule.kind).label(rule)}. This version cannot edit this check.</p>;
}
