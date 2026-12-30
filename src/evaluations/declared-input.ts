import { evidenceLoss } from "./checks/tool-evidence";
import { ownInput } from "./checks/own-input";
import { sanitizeWithReport } from "../verification/serialization";
import { structurallyEqual } from "../verification/predicates";
import { compareWithSchema, SchemaBudget, type SchemaVerdict } from "./json-schema";
import type { Snapshot } from "./protocol";
import { declaredInputs } from "./run-review/conversation";
import { STEP_VALUE_LIMITS } from "./step-value-limits";

type Tool = Snapshot["tools"][number];
/** A call that a model asked for. `args` is what it wrote, before a library checked or changed it. */
export interface AskedInput { spanId: string; id: string | null; name: string; args: unknown }

/** A run can hold the same declarations in each of its model calls. More forms of one tool than this are not told apart. */
const MAX_FORMS = 8;

/** What the model calls of a run declare as the input of each tool. */
function collectDeclared(attributes: ReadonlyArray<Record<string, unknown> | null>): Map<string, unknown[]> {
  const found = new Map<string, Map<string, unknown>>(), seen = new Set<string>();
  for (const own of attributes) if (own) for (const { name, schema } of declaredInputs(own, seen)) {
    const forms = found.get(name) ?? new Map<string, unknown>();
    forms.set(JSON.stringify(schema), schema);
    found.set(name, forms);
  }
  return new Map([...found].map(([name, forms]) => [name, [...forms.values()]]));
}

const unknown = (reason: string): SchemaVerdict => ({ fits: "unknown", reason });
/** The answer that all of them give. */
const shared = (verdicts: readonly SchemaVerdict[], reason: string): SchemaVerdict =>
  verdicts.every(({ fits }) => fits === verdicts[0].fits) ? verdicts[0] : verdicts.find(({ fits }) => fits === "unknown") ?? unknown(reason);

/**
 * Compares what the model asked for with what it was told about each tool. A library can drop, add or convert fields before
 * the tool runs, so the input of a step counts only where no request was recorded. `requests` lists those that do not fit, or
 * could not be compared, and that no step certainly belongs to: a library refuses some of them.
 */
export function compareWithDeclared(calls: ReadonlyArray<{ tool: Tool; id: string | null }>, asked: readonly AskedInput[], attributes: ReadonlyArray<Record<string, unknown> | null>): { steps: Map<Tool, SchemaVerdict>; requests: Array<{ spanId: string; name: string; declared: SchemaVerdict }> } {
  const declared = collectDeclared(attributes), budget = new SchemaBudget(), steps = new Map<Tool, SchemaVerdict>(), claimed = new Set<AskedInput>();
  const compare = (name: string, input: unknown): SchemaVerdict => {
    const forms = declared.get(name)!;
    if (forms.length > MAX_FORMS) return unknown("It was declared in too many different ways.");
    if (typeof input === "string") return unknown("Its arguments were recorded as text, not as fields.");
    return shared(forms.map(form => compareWithSchema(input, form, budget)), "It was declared in different ways, and the arguments fit only some of them.");
  };
  const judged = new Map<AskedInput, SchemaVerdict>();
  const judge = (request: AskedInput): SchemaVerdict => {
    const known = judged.get(request);
    if (known) return known;
    const { value, redacted, truncation } = sanitizeWithReport(request.args, { limits: STEP_VALUE_LIMITS });
    const loss = evidenceLoss({ status: redacted ? "redacted" : truncation ? "truncated" : "available", source: "inputPayload", value }), verdict = loss === null ? compare(request.name, value) : unknown(`Its arguments ${loss}.`);
    judged.set(request, verdict);
    return verdict;
  };
  const requests = [...new Map(asked.filter(({ name }) => declared.has(name)).map(request => [JSON.stringify([request.name, request.id, request.args]), request])).values()];
  for (const { tool, id } of calls) {
    if (!declared.has(tool.name)) continue;
    const named = requests.filter(({ name }) => name === tool.name), loss = evidenceLoss(tool.arguments), input = loss === null ? tool.arguments!.value : null, own = ownInput(input);
    const byId = id === null ? [] : named.filter(request => request.id === id), possible = named.filter(request => id === null || request.id === null);
    const certain = byId.length ? byId : loss === null ? possible.filter(({ args }) => structurallyEqual(args, own)) : [];
    for (const request of certain) claimed.add(request);
    if (certain.length) { steps.set(tool, shared(certain.map(judge), "The trace states different arguments for it.")); continue; }
    if (loss !== null) { steps.set(tool, unknown(`Its arguments ${loss}.`)); continue; }
    // MCP libraries add `_meta`, but a model can invent it as well.
    const added = own !== input && typeof input === "object" && Object.hasOwn(input!, "_meta") ? [compare(tool.name, input)] : [];
    steps.set(tool, shared([compare(tool.name, own), ...added, ...possible.map(judge)], added.length ? "It is not clear whether the model wrote “_meta”." : "It is not clear which request of the model it belongs to."));
  }
  return { steps, requests: requests.flatMap(request => {
    const verdict = claimed.has(request) ? null : judge(request);
    return verdict && verdict.fits !== "yes" ? [{ spanId: request.spanId, name: request.name, declared: verdict }] : [];
  }) };
}
