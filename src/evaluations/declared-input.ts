import { evidenceLoss } from "./checks/tool-evidence";
import { ownInput } from "./checks/own-input";
import { compareWithSchema, type SchemaVerdict } from "./json-schema";
import type { Snapshot } from "./protocol";
import { declaredInputs } from "./run-review/conversation";

/** A run can hold the same declarations in each of its model calls. More forms of one tool than this are not told apart. */
const MAX_FORMS = 8;

/** What the model calls of a run declare as the input of each tool. */
export function collectDeclared(attributes: ReadonlyArray<Record<string, unknown> | null>): Map<string, unknown[]> {
  const found = new Map<string, Map<string, unknown>>(), seen = new Set<string>();
  for (const own of attributes) if (own) for (const { name, schema } of declaredInputs(own, seen)) {
    const forms = found.get(name) ?? new Map<string, unknown>();
    forms.set(JSON.stringify(schema), schema);
    found.set(name, forms);
  }
  return new Map([...found].map(([name, forms]) => [name, [...forms.values()]]));
}

/** Null when no model call declared this tool with its input. */
export function compareWithDeclared(tool: Pick<Snapshot["tools"][number], "name" | "arguments">, declared: ReadonlyMap<string, unknown[]>): SchemaVerdict | null {
  const forms = declared.get(tool.name);
  if (!forms) return null;
  const loss = evidenceLoss(tool.arguments);
  if (loss !== null) return { fits: "unknown", reason: `Its arguments ${loss}.` };
  if (forms.length > MAX_FORMS) return { fits: "unknown", reason: "It was declared in too many different ways." };
  const input = ownInput(tool.arguments!.value);
  if (typeof input === "string") return { fits: "unknown", reason: "Its arguments were recorded as text, not as fields." };
  const verdicts = forms.map(form => compareWithSchema(input, form));
  return verdicts.every(({ fits }) => fits === verdicts[0].fits) ? verdicts[0] : verdicts.find(({ fits }) => fits === "unknown") ?? { fits: "unknown", reason: "It was declared in different ways, and the arguments fit only some of them." };
}
