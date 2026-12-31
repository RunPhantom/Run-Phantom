export type Fields = Record<string, unknown>;
export const isFields = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
/** What a schema can say about a field without giving it a value. A `$ref` is not among them, because its definition stands elsewhere. */
const isText = (value: unknown) => typeof value === "string", isNumber = (value: unknown) => typeof value === "number", isFlag = (value: unknown) => typeof value === "boolean";
const isKind = (value: unknown): boolean => isText(value) && /^(?:string|number|integer|boolean|object|array|null)$/i.test(value as string) || Array.isArray(value) && value.every(isKind);
const isSchema = (value: unknown): boolean => isFlag(value) || isFields(value) && Object.entries(value).every(([key, inner]) => SCHEMA_WORDS.get(key)?.(inner) ?? false);
const areSchemas = (value: unknown): boolean => Array.isArray(value) ? value.every(isSchema) : isFields(value) && Object.values(value).every(isSchema);
const SCHEMA_WORDS = new Map<string, (value: unknown) => boolean>([
  ["type", isKind], ["default", value => value === null], ["required", value => Array.isArray(value) && value.every(isText)], ["items", value => isSchema(value) || Array.isArray(value) && areSchemas(value)],
  ...["title", "description", "format", "pattern"].map(key => [key, isText] as const), ...["nullable", "uniqueItems"].map(key => [key, isFlag] as const),
  ...["minLength", "maxLength", "minItems", "maxItems", "minimum", "maximum"].map(key => [key, isNumber] as const), ...["additionalProperties", "additionalItems", "contains", "propertyNames", "not"].map(key => [key, isSchema] as const),
  ...["properties", "patternProperties", "$defs", "definitions", "anyOf", "oneOf", "allOf", "prefixItems"].map(key => [key, areSchemas] as const),
]);
/** Whether this describes a field as a JSON schema does, and holds no value for it. */
export const declaresOnly = (value: unknown): boolean => isFields(value) && ["type", "anyOf", "oneOf", "allOf"].some(key => Object.hasOwn(value, key)) && isSchema(value);
