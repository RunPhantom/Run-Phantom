import type { ToolInputRule } from "../../../../../src/evaluations/protocol";
import { FormGrid, ToolField, type RuleForm, type RuleFormProps } from "./form";

function ToolInputForm({ rule, onChange, facts }: RuleFormProps) {
  return <FormGrid>
    <ToolField value={(rule as ToolInputRule).tool ?? ""} facts={facts} label="Tool (optional)" hint="Leave it empty to look at every tool." onChange={tool => onChange({ kind: "toolInput", ...(tool ? { tool } : {}) })} />
    <p className="evaluation-hint check-wide">Compares what the model asked for with the fields, types and limits that it was told about. An extra field fails only if the tool forbids extra fields. The trace has to hold the tool definitions of a model call.</p>
  </FormGrid>;
}
export const toolInputForm: RuleForm<"toolInput"> = { kind: "toolInput", title: "Declared tool input", ready: true, create: () => ({ kind: "toolInput" }), Form: ToolInputForm };
