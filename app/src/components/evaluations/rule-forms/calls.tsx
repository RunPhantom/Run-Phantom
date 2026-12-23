import type { RuleForm } from "./form";
import { ToolPathEditor } from "../ToolPathEditor";

export const callsForm: RuleForm<"calls"> = { kind: "calls", title: "Tool path", ready: true, create: () => ({ kind: "calls", order: "same", extra: "forbid", calls: [] }), Form: ToolPathEditor };
