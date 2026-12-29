import { structurallyEqual } from "../verification/predicates";
import { UNAVAILABLE_EVIDENCE } from "./protocol";

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const MAX_PROBLEMS = 3, MAX_NODES = 5_000, MAX_DEPTH = 32, MAX_NAME = 60;
/** Keywords that describe a value and never refuse one. `format` is one of them unless a validator is told otherwise. */
const DESCRIPTIVE = new Set(["$schema", "$id", "$comment", "$defs", "definitions", "title", "description", "default", "examples", "example", "deprecated", "readOnly", "writeOnly", "format", "strict", "propertyOrdering", "$anchor", "contentEncoding", "contentMediaType"]);
const READ = new Set(["type", "nullable", "enum", "const", "properties", "required", "additionalProperties", "items", "prefixItems", "minItems", "maxItems", "minLength", "maxLength", "minProperties", "maxProperties",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "anyOf", "oneOf", "allOf", "$ref"]);
const WORDS: Record<string, string> = { string: "text", number: "a number", integer: "a whole number", boolean: "true or false", null: "null", array: "a list", object: "an object" };

export type SchemaVerdict = { fits: "yes" } | { fits: "no"; problems: string[] } | { fits: "unknown"; reason: string };

const typeOf = (value: unknown): string => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
const isType = (value: unknown, type: string): boolean => type === "integer" ? typeof value === "number" && Number.isInteger(value) : typeOf(value) === type;
const own = (value: Record<string, unknown>, key: string): boolean => Object.hasOwn(value, key);

/**
 * Compares a value with the part of JSON Schema that tools use to declare their input. A problem is reported only when it is
 * certain. A keyword that is not read here leaves the answer open, and so does a pattern, because a pattern from a trace could
 * keep the daemon busy for minutes. The problems name fields and never values.
 */
export function compareWithSchema(value: unknown, schema: unknown): SchemaVerdict {
  let nodes = 0;
  interface Found { problems: string[]; open: string | null }
  const none = (): Found => ({ problems: [], open: null }), open = (reason: string): Found => ({ problems: [], open: reason });
  const merge = (all: readonly Found[]): Found => ({ problems: all.flatMap(({ problems }) => problems), open: all.find(found => found.open !== null)?.open ?? null });
  function resolve(reference: string): unknown {
    if (reference === "#") return schema;
    if (!reference.startsWith("#/")) return undefined;
    return reference.slice(2).split("/").reduce<unknown>((at, part) => {
      const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
      return isObject(at) && own(at, key) ? at[key] : undefined;
    }, schema);
  }
  function visit(value: unknown, schema: unknown, path: string, depth: number): Found {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) return open("The declared input is too large to compare.");
    if (schema === true) return none();
    const name = path || "The input", problem = (text: string): Found => ({ problems: [`${name} ${text}`], open: null });
    if (schema === false) return problem("is not allowed");
    if (!isObject(schema)) return open("The declared input was not recorded in full.");
    if (typeof value === "string" && UNAVAILABLE_EVIDENCE.test(value)) return open("Part of the input was masked or shortened.");
    const found: Found[] = [], unread = Object.keys(schema).find(key => !READ.has(key) && !DESCRIPTIVE.has(key) && !key.startsWith("x-"));
    if (unread !== undefined) found.push(open(`The declared input uses “${unread.slice(0, MAX_NAME)}”, which is not compared.`));
    const unclear = () => found.push(open("The declared input was not recorded in full or is not valid."));
    if (schema.nullable === true && value === null) return merge(found);
    if (own(schema, "$ref")) {
      const target = typeof schema.$ref === "string" ? resolve(schema.$ref) : undefined;
      found.push(target === undefined ? open("The declared input points to a part that was not recorded.") : visit(value, target, path, depth + 1));
    }
    if (own(schema, "type")) {
      const types = (Array.isArray(schema.type) ? schema.type : [schema.type]).map(type => typeof type === "string" ? type.toLowerCase() : "");
      if (!types.length || types.some(type => !own(WORDS, type))) unclear();
      else if (!types.some(type => isType(value, type))) return problem(`is ${typeOf(value) === "number" && types.includes("integer") ? "not a whole number" : `${WORDS[typeOf(value)] ?? "nothing"}, but it has to be ${types.map(type => WORDS[type]).join(" or ")}`}`);
    }
    if (own(schema, "enum")) {
      if (!Array.isArray(schema.enum) || UNAVAILABLE_EVIDENCE.test(JSON.stringify(schema.enum))) unclear();
      else if (!schema.enum.some(item => structurallyEqual(item, value))) found.push(problem("is not one of the allowed values"));
    }
    if (own(schema, "const")) {
      if (UNAVAILABLE_EVIDENCE.test(JSON.stringify(schema.const) ?? "")) unclear();
      else if (!structurallyEqual(schema.const, value)) found.push(problem("is not the allowed value"));
    }
    const size = (least: string, most: string, count: number, one: string, many: string) => {
      for (const [key, wrong, word] of [[least, (limit: number) => count < limit, "fewer"], [most, (limit: number) => count > limit, "more"]] as const) {
        if (!own(schema, key)) continue;
        const limit = schema[key];
        if (typeof limit !== "number") unclear(); else if (wrong(limit)) found.push(problem(`has ${word} than ${limit} ${limit === 1 ? one : many}`));
      }
    };
    if (typeof value === "string") size("minLength", "maxLength", [...value].length, "character", "characters");
    if (typeof value === "number") for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"] as const) {
      if (!own(schema, key)) continue;
      const limit = schema[key], low = key.endsWith("inimum");
      // In older schemas this is a mark on the plain limit.
      if (typeof limit === "boolean" && key.startsWith("exclusive")) { if (limit && value === schema[low ? "minimum" : "maximum"]) found.push(problem(`has to be ${low ? "above" : "below"} ${value}`)); continue; }
      if (typeof limit !== "number") { unclear(); continue; }
      if (low ? value < limit : value > limit) found.push(problem(`is ${low ? "below" : "above"} ${limit}`));
      else if (key.startsWith("exclusive") && value === limit) found.push(problem(`has to be ${low ? "above" : "below"} ${limit}`));
    }
    if (Array.isArray(value)) {
      size("minItems", "maxItems", value.length, "entry", "entries");
      const first = own(schema, "prefixItems") ? schema.prefixItems : [];
      if (!Array.isArray(first)) unclear();
      else for (const [index, item] of value.entries()) {
        const rule = index < first.length ? first[index] : own(schema, "items") ? schema.items : true;
        // In older schemas a list here belongs to the first entries.
        if (Array.isArray(rule)) { found.push(open("The declared input uses a list for “items”, which is not compared.")); break; }
        found.push(visit(item, rule, `${path}[${index}]`, depth + 1));
      }
    }
    if (isObject(value)) {
      size("minProperties", "maxProperties", Object.keys(value).length, "field", "fields");
      const properties = own(schema, "properties") ? schema.properties : {}, required = own(schema, "required") ? schema.required : [];
      const at = (key: string) => `${path ? `${path}.` : ""}${key.length > MAX_NAME ? `${key.slice(0, MAX_NAME)}…` : key}`;
      if (!isObject(properties)) unclear();
      else {
        for (const [key, item] of Object.entries(value)) {
          if (own(properties, key)) found.push(visit(item, properties[key], at(key), depth + 1));
          else if (schema.additionalProperties === false && !own(schema, "patternProperties")) found.push({ problems: [`${at(key)} is not a declared field`], open: null });
          else if (own(schema, "additionalProperties") && !own(schema, "patternProperties")) found.push(visit(item, schema.additionalProperties, at(key), depth + 1));
        }
      }
      // A list of names is what a draft 3 schema never had, and a mark on the field itself is no list either.
      if (Array.isArray(required) && required.every(key => typeof key === "string" && !UNAVAILABLE_EVIDENCE.test(key))) {
        for (const key of required as string[]) if (!own(value, key)) found.push({ problems: [`${at(key)} is missing`], open: null });
      } else unclear();
    }
    for (const key of ["anyOf", "oneOf", "allOf"] as const) {
      if (!own(schema, key)) continue;
      const list = schema[key];
      if (!Array.isArray(list) || !list.length) { unclear(); continue; }
      const each = list.map(item => visit(value, item, path, depth + 1));
      if (key === "allOf") { found.push(...each); continue; }
      const fitting = each.filter(({ problems, open }) => !problems.length && open === null).length, unsure = each.filter(({ problems, open }) => !problems.length && open !== null);
      if (key === "oneOf" && fitting > 1) found.push(problem("fits more than one of the declared forms"));
      else if (unsure.length && (key === "oneOf" || !fitting)) found.push(unsure[0]);
      else if (!fitting) {
        // One form beside null is an optional value, so its own problem says more.
        const real = each.filter((_, index) => { const item = list[index]; return !(isObject(item) && item.type === "null"); });
        found.push(real.length === 1 ? real[0] : problem("fits none of the declared forms"));
      }
    }
    return merge(found);
  }
  const { problems, open: reason } = visit(value, schema, "", 0), distinct = [...new Set(problems)];
  if (distinct.length) return { fits: "no", problems: distinct.length > MAX_PROBLEMS ? [...distinct.slice(0, MAX_PROBLEMS - 1), `${distinct.length - MAX_PROBLEMS + 1} more problems`] : distinct };
  return reason === null ? { fits: "yes" } : { fits: "unknown", reason };
}
