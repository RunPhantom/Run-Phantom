import { selectPath } from "../verification/state-select";

/**
 * IDs that name a person, who may want two things, a place that holds many, or one request, which is new for each repeat. None of them
 * says what a call was about.
 */
const NOT_THE_WORK = /(?:user|member|customer|account|person|patient|student|teacher|employee|contact|client|tenant|org|organization|workspace|project|repo|repository|folder|cart|basket|channel|thread|board|page|request|call|trace|session|correlation|conversation|message|idempotency)[._]?id$/i;

/**
 * The path of the one ID of the work in the input of a call, or of its only value. Null when there are several, or when the path cannot be
 * written or the value is neither text nor a number, which a count for each value cannot group by.
 */
function pathOfTheWork(input: unknown): string | null {
  const ids: Array<{ path: string; usable: boolean }> = [], all: typeof ids = [];
  const visit = (value: unknown, path: string, written: boolean): void => {
    if (typeof value === "object" && value !== null) {
      for (const [key, item] of Object.entries(value)) visit(item, path ? `${path}.${key}` : key, written && key !== "" && !key.includes("."));
      return;
    }
    const leaf = { path, usable: written && path !== "" && (typeof value === "number" || typeof value === "string" && value.trim() !== "") };
    all.push(leaf);
    if (/(?:^|[._])id$|Id$|ID$/.test(path) && !NOT_THE_WORK.test(path)) ids.push(leaf);
  };
  visit(input, "", true);
  const [only, ...more] = all.length === 1 ? all : ids;
  return only?.usable && !more.length ? only.path : null;
}

/**
 * What a repeated call was about, as the path of its ID, or null when only the whole input can tell. `inputs` are those of all calls of
 * the tool in the run: two different ones with the same ID show that it names a place, such as a room, and not the work.
 */
export function subjectOf(input: unknown, inputs: readonly unknown[]): string | null {
  const path = pathOfTheWork(input);
  if (path === null) return null;
  const id = selectPath(input, path).value;
  return inputs.some(other => selectPath(other, path).value === id && JSON.stringify(other) !== JSON.stringify(input)) ? null : path;
}
