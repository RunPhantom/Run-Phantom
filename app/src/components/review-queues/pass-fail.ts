import type { ReviewSchema } from "../../../../src/review-queues/protocol";

export interface PassFailField { key: string; label: string; pass: string; fail: string }

/**
 * The one field of a queue that asks whether the answer passed. Only a choice field that names both outcomes counts: a yes/no
 * field can ask anything, and guessing would record a verdict nobody gave.
 */
export function passFailField(schema: ReviewSchema): PassFailField | null {
  const fields = schema.fields.flatMap(({ key, label, type, choices }): PassFailField[] => {
    if (type !== "enum" || choices?.length !== 2) return [];
    const named = (pattern: RegExp) => choices.find((choice): choice is string => typeof choice === "string" && pattern.test(choice.trim()));
    const pass = named(/^pass(ed)?$/i), fail = named(/^fail(ed)?$/i);
    return pass !== undefined && fail !== undefined ? [{ key, label, pass, fail }] : [];
  });
  return fields.length === 1 ? fields[0]! : null;
}
