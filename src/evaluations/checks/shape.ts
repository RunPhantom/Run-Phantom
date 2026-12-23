import type { CheckModule, Shape, ShapeRule } from "../protocol";
import { holdsMask, isMasked } from "./masks";
import { array, boundedText, expectation, fields, number, object } from "../validation-primitives";
import { isSensitiveKey } from "../../verification/redaction";
import { JSON_SOURCE_SCHEMAS, judgeSource, parseSource, sourceLabel, typeWord } from "./json-source";
import { oneOf, parseFlag, plural, refuse, shown } from "./parsing";

export const SHAPE_LIMITS = { MAX_DEPTH: 8, MAX_NODES: 200, MAX_CHOICES: 20, MAX_CHARACTERS: 16 * 1024 } as const;
const TYPES = ["string", "number", "integer", "boolean", "null", "any", "object", "array"] as const;
type Choice = string | number | boolean | null;

/** Evidence that holds a credential is redacted, so a field with such a name could never be checked. */
export function parseFieldName(value: unknown): string {
  const name = boundedText(value, "Field name");
  expectation(name);
  return isSensitiveKey(name) ? refuse("A shape cannot name a field that holds a credential") : name;
}

function parseShape(value: unknown, depth: number, budget: { nodes: number }, isField: boolean): Shape {
  if (depth > SHAPE_LIMITS.MAX_DEPTH) return refuse(`A shape can be at most ${SHAPE_LIMITS.MAX_DEPTH} levels deep`);
  if (++budget.nodes > SHAPE_LIMITS.MAX_NODES) return refuse(`A shape can have at most ${SHAPE_LIMITS.MAX_NODES} parts`);
  const node = object(value, "shape"), type = oneOf(node.type, TYPES, "Shape type");
  fields(node, ["type", "optional", "nullable", ...(type === "object" ? ["fields", "extra"] : type === "array" ? ["items", "minItems", "maxItems"] : ["oneOf"])], "shape");
  if (parseFlag(node, "optional") && !isField) return refuse("Only a field of an object can be optional");
  const options = { ...(node.optional ? { optional: true as const } : {}), ...(parseFlag(node, "nullable") ? { nullable: true as const } : {}) };
  if (type === "object") {
    const parsed: Record<string, Shape> = {}, given = object(node.fields, "Shape fields");
    for (const name of Object.keys(given)) parsed[parseFieldName(name)] = parseShape(given[name], depth + 1, budget, true);
    if (Object.hasOwn(node, "extra") && node.extra !== "forbid") return refuse("extra must be forbid or left out");
    return { type, fields: parsed, ...(node.extra ? { extra: "forbid" } : {}), ...options };
  }
  if (type === "array") {
    const items = parseShape(node.items, depth + 1, budget, false);
    const min = Object.hasOwn(node, "minItems") ? { minItems: number(node.minItems, "minItems", true) } : {}, max = Object.hasOwn(node, "maxItems") ? { maxItems: number(node.maxItems, "maxItems", true) } : {};
    if (min.minItems !== undefined && max.maxItems !== undefined && min.minItems > max.maxItems) return refuse("minItems cannot be above maxItems");
    return { type, items, ...min, ...max, ...options };
  }
  if (!Object.hasOwn(node, "oneOf")) return { type, ...options };
  const choices = array(node.oneOf, "oneOf", SHAPE_LIMITS.MAX_CHOICES, 1);
  expectation(choices);
  if (!choices.every((choice): choice is Choice => (choice === null || typeof choice !== "object") && hasType(type, choice))) return refuse(`Every allowed value must have the type ${type}`);
  return { type, oneOf: choices, ...options };
}
function parse(value: Record<string, unknown>): ShapeRule {
  fields(value, ["kind", "from", "shape"], "shape rule");
  const rule: ShapeRule = { kind: "shape", from: parseSource(value.from, false), shape: parseShape(value.shape, 1, { nodes: 0 }, false) };
  if (JSON.stringify(rule.shape).length > SHAPE_LIMITS.MAX_CHARACTERS) return refuse(`A shape can have at most ${SHAPE_LIMITS.MAX_CHARACTERS} characters`);
  return rule;
}

function hasType(type: Shape["type"], value: unknown): boolean {
  switch (type) {
    case "any": return true;
    case "null": return value === null;
    case "integer": return Number.isInteger(value);
    case "array": return Array.isArray(value);
    case "object": return typeof value === "object" && value !== null && !Array.isArray(value);
    default: return typeof value === type;
  }
}
const TYPE_WORDS: Record<Shape["type"], string> = { string: "text", number: "a number", integer: "a whole number", boolean: "true or false", null: "null", any: "any value", object: "an object", array: "a list" };

interface Mismatch { reason: string; actual: unknown; expected: unknown }
/** Reads each captured value at most once per listed field. `path` holds rule names and list positions, never a captured name. */
function firstMismatch(shape: Shape, value: unknown, path: string, masked: string[]): Mismatch | null {
  const mismatch = (problem: string, expected: unknown = TYPE_WORDS[shape.type]): Mismatch => ({ reason: `${shown(path) || "The value"} ${problem}`, actual: value, expected });
  // Nobody knows what a mask replaced, so it neither meets nor breaks the shape.
  if (shape.type !== "any" && isMasked(value) || "oneOf" in shape && shape.oneOf && holdsMask(value)) { masked.push(path); return null; }
  if (value === null && shape.nullable) return null;
  if (!hasType(shape.type, value)) return mismatch(`is ${shape.type === "integer" && typeof value === "number" ? "not whole" : typeWord(value)}. Expected ${TYPE_WORDS[shape.type]}.`);
  if (shape.type === "object") {
    const captured = value as Record<string, unknown>, names = Object.keys(shape.fields);
    for (const name of names) {
      const field = shape.fields[name], fieldPath = path ? `${path}.${name}` : name;
      if (!Object.hasOwn(captured, name)) {
        if (field.optional) continue;
        return { reason: `${shown(fieldPath)} is missing.`, actual: value, expected: TYPE_WORDS[field.type] };
      }
      const found = firstMismatch(field, captured[name], fieldPath, masked);
      if (found) return found;
    }
    return shape.extra && Object.keys(captured).some(name => !Object.hasOwn(shape.fields, name)) ? mismatch("has a field that is not in the shape.", names) : null;
  }
  if (shape.type === "array") {
    const captured = value as unknown[], has = `has ${plural(captured.length, "entry", "entries")}.`;
    if (shape.minItems !== undefined && captured.length < shape.minItems) return mismatch(`${has} Expected at least ${shape.minItems}.`, { min: shape.minItems });
    if (shape.maxItems !== undefined && captured.length > shape.maxItems) return mismatch(`${has} Expected at most ${shape.maxItems}.`, { max: shape.maxItems });
    for (let index = 0; index < captured.length; index++) {
      const found = firstMismatch(shape.items, captured[index], `${path}[${index}]`, masked);
      if (found) return found;
    }
    return null;
  }
  return !shape.oneOf || shape.oneOf.some(choice => choice === value) ? null : mismatch("is not one of the allowed values.", shape.oneOf);
}

/** Paths of lists that an empty list would satisfy. The label must name them, because such a pass is easy to miss. */
function emptyLists(shape: Shape, path: string): string[] {
  if (shape.type === "object") return Object.entries(shape.fields).flatMap(([name, field]) => emptyLists(field, path ? `${path}.${name}` : name));
  if (shape.type !== "array") return [];
  return [...(shape.minItems ? [] : [path || "the top level"]), ...emptyLists(shape.items, `${path}[]`)];
}
function label({ from, shape }: ShapeRule): string {
  const lists = emptyLists(shape, ""), first = lists.slice(0, 3).join(", "), more = lists.length > 3 ? ` and ${lists.length - 3} more` : "";
  const what = shape.type === "object" ? (Object.keys(shape.fields).length ? `an object with ${plural(Object.keys(shape.fields).length, "field")}` : shape.extra ? "an empty object" : "any object") : TYPE_WORDS[shape.type];
  return `${sourceLabel(from)} is ${what}${lists.length ? ` (an empty list is allowed at ${first}${more})` : ""}`;
}

export const shapeCheck: CheckModule<ShapeRule> = {
  kind: "shape", version: "shape:1", parse, label,
  // The whole shape is often larger than a stored result, so `expected` holds only the part that matters.
  evaluate: (rule, snapshot) => judgeSource(rule.from, snapshot, TYPE_WORDS[rule.shape.type], value => {
    const masked: string[] = [], mismatch = firstMismatch(rule.shape, value, "", masked);
    if (!mismatch && masked.length) return { status: "inconclusive", reason: `${shown(masked[0]) || "The value"} was masked.` };
    return mismatch ? { status: "fail", ...mismatch } : { status: "pass", reason: "The value has the expected shape." };
  }),
  schema: { type: "object", required: ["kind", "from", "shape"], additionalProperties: false, properties: {
    kind: { const: "shape" }, from: { oneOf: JSON_SOURCE_SCHEMAS },
    shape: { type: "object", required: ["type"], description: `Nested shapes, at most ${SHAPE_LIMITS.MAX_DEPTH} levels and ${SHAPE_LIMITS.MAX_NODES} parts. `
      + "type is string, number, integer, boolean, null, any, object or array. An object has fields (name to shape) and may set extra: forbid. An array has items (a shape), minItems and maxItems; without minItems an empty list passes. "
      + "Other types may set oneOf. Any shape may set nullable: true, and a field may set optional: true.",
      properties: { type: { enum: TYPES }, optional: { const: true }, nullable: { const: true }, oneOf: { type: "array", minItems: 1, maxItems: SHAPE_LIMITS.MAX_CHOICES }, fields: { type: "object" }, extra: { const: "forbid" },
        items: { type: "object" }, minItems: { type: "integer", minimum: 0 }, maxItems: { type: "integer", minimum: 0 } }, additionalProperties: false },
  } },
};
