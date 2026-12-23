import { useCallback, useState } from "react";

/** Counts fields whose text is not part of its check yet, such as half a number. Give `report` to `UnfinishedText`. */
export function useUnfinishedFields() {
  const [fields, setFields] = useState<ReadonlySet<string>>(new Set());
  const report = useCallback((field: string, on: boolean) => setFields(previous => { const next = new Set(previous); if (on) next.add(field); else next.delete(field); return next; }), []);
  return { unfinished: fields.size > 0, report };
}
