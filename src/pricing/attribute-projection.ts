/** Attributes up to this many bytes are read as captured. */
export const PROJECT_ATTRIBUTES_ABOVE_BYTES = 4 * 1024;

// One character past the longest identity normalizeUsage accepts, so a truncated value stays invalid instead of becoming a different model.
const TEXT_CHARS = 257;
const NESTED_BYTES = 4 * 1024;

/**
 * SQL for a span's attributes without their long values. Exporters store whole
 * prompts and responses as attributes, but tokens, model and cost are short, so
 * a long prompt must neither hide what the call used nor be read into memory.
 * Decimals are copied as written: SQLite prints a REAL with digits that the
 * lossless-number check refuses. Repeated keys survive and stay detectable. Text that is not a JSON object
 * becomes '', which readers treat as unavailable.
 */
export function shortAttributesSql(column: string): string {
  return `CASE WHEN json_valid(${column}) AND json_type(${column}) = 'object' THEN (
    SELECT json_group_object(key, CASE type
      WHEN 'text' THEN substr(value, 1, ${TEXT_CHARS})
      WHEN 'real' THEN json(${column} -> fullkey)
      WHEN 'true' THEN json('true')
      WHEN 'false' THEN json('false')
      WHEN 'object' THEN CASE WHEN octet_length(value) <= ${NESTED_BYTES} THEN json(value) END
      WHEN 'array' THEN CASE WHEN octet_length(value) <= ${NESTED_BYTES} THEN json(value) END
      ELSE value END)
    FROM json_each(${column})) ELSE '' END`;
}
