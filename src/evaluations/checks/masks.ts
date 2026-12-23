import { isWithheld } from "../tool-response";
import type { IgnoreTree } from "./json-difference";

/** Hashes can stand for a masked value, but a tool also returns hashes of its own, so here they are read as written. */
const HASH = /^(?:(?:md5|sha\d{1,3})[:=-])?[0-9a-f]{32,128}$/i;
/** A marker inside a longer text. Round brackets count only with the two words that nobody writes there by chance. */
const INSIDE = /[[<{]{1,3}(?:[a-z]{1,20}[ _-])?(?:redacted|masked|filtered|removed|hidden|omitted|elided|scrubbed|withheld)(?:[ _-][^[\]<>(){},:=]{0,80})?[\]>}]{1,3}|\((?:redacted|masked)\)/i;

/** Whether a mask replaced the whole value, so nobody can say what it was, not even its type. */
export const isMasked = (value: unknown): boolean => typeof value === "string" && !HASH.test(value.trim()) && isWithheld(value);
/** Whether a mask hides all or part of a text, or of any text in a JSON value. */
export function holdsMask(value: unknown, ignore?: IgnoreTree | null): boolean {
  if (typeof value === "string") return isMasked(value) || INSIDE.test(value);
  if (typeof value !== "object" || value === null) return false;
  return Object.entries(value).some(([name, item]) => ignore?.get(name) !== null && holdsMask(item, ignore?.get(name)));
}
