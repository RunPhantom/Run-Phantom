/**
 * IDs that name a person, who may want two things, a place that holds many, or one request, which is new for each repeat. None of them
 * says what a call was about.
 */
const NOT_THE_WORK = /(?:user|member|customer|account|person|patient|student|teacher|employee|contact|client|tenant|org|organization|workspace|project|repo|repository|folder|cart|basket|channel|thread|board|page|request|call|trace|session|correlation|conversation|message|idempotency)[._]?id$/i;

/**
 * The path of the one ID of the work in the input of a call, or of its only value. Null when there are several, or when the path cannot be
 * written or the value is not text, which a count for each value cannot group by.
 */
export function pathOfTheWork(input: unknown): string | null {
  const ids: Array<{ path: string; usable: boolean }> = [], all: typeof ids = [];
  const visit = (value: unknown, path: string, written: boolean): void => {
    if (typeof value === "object" && value !== null) {
      for (const [key, item] of Object.entries(value)) visit(item, path ? `${path}.${key}` : key, written && key !== "" && !key.includes("."));
      return;
    }
    const leaf = { path, usable: written && path !== "" && typeof value === "string" && value.trim() !== "" };
    all.push(leaf);
    if (/(?:^|[._])id$|Id$|ID$/.test(path) && !NOT_THE_WORK.test(path)) ids.push(leaf);
  };
  visit(input, "", true);
  const [only, ...more] = all.length === 1 ? all : ids;
  return only?.usable && !more.length ? only.path : null;
}
