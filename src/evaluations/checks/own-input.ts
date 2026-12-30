const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const LANGCHAIN_FIELDS = ["input_str", "inputs", "tags", "metadata", "kwargs"];
/** Some tracers wrap the input in facts about this one call, such as its ID and step number, so no two would ever be the same. */
export function ownInput(value: unknown): unknown {
  if (!isObject(value)) return value;
  if (typeof value.input_str === "string" && Object.keys(value).length === LANGCHAIN_FIELDS.length && LANGCHAIN_FIELDS.every(key => Object.hasOwn(value, key))) return value.inputs ?? value.input_str;
  const { _meta, ...rest } = value;
  return _meta === undefined ? value : rest;
}
