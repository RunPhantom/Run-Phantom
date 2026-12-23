import { ReadOnlyRule, type RuleForm } from "./form";

export const limitForm: RuleForm = { kind: "limit", title: "Limit", ready: false, create: null, Form: ReadOnlyRule };
