import type { DatasetCase } from "./protocol";

type CaseExtras = Pick<DatasetCase, "key" | "expectedAnswer">;
/**
 * Every place that rebuilds a case field by field must spread this, or a saved key or answer is lost. A field the caller
 * leaves out keeps the value of `saved`, and an empty answer clears it. Absent fields are omitted, because null would change the hash.
 */
export function copyCaseExtras(item: CaseExtras, saved?: CaseExtras): CaseExtras {
  const key = item.key ?? saved?.key, expectedAnswer = item.expectedAnswer ?? saved?.expectedAnswer;
  return { ...(key === undefined ? {} : { key }), ...(expectedAnswer ? { expectedAnswer } : {}) };
}
