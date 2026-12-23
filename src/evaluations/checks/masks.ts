import { selectPath } from "../../verification/state-select";
import type { Snapshot } from "../protocol";
import { isWithheld } from "../tool-response";
import { ignoredInEntry, type IgnoreTree } from "./json-difference";

/** Hashes can stand for a masked value, but a tool also returns hashes of its own, so here they are read as written. */
const HASH = /^(?:(?:md5|sha\d{1,3})[:=-])?[0-9a-f]{32,128}$/i;
/** What common redaction tools write in place of a personal value. Upper case only, because lower case can be code. */
const KINDS = "(?:PII|PERSON|NAME|EMAIL|EMAIL_ADDRESS|PHONE|PHONE_NUMBER|ADDRESS|LOCATION|SSN|US_SSN|CREDIT_CARD|CREDIT_CARD_NUMBER|CARD_NUMBER|IBAN|IBAN_CODE|IP_ADDRESS|DATE_TIME|DATE_OF_BIRTH|PASSWORD|API_KEY|SECRET|TOKEN)(?:_\\d{1,3})?";
/** These also name variables, so they count only alone in [] or <>, and never in {{ }} or after a name. */
const MORE_KINDS = `(?:${[
  "PHI", "NRP", "(?:PERSON|FIRST|LAST|MIDDLE|FULL|PATIENT)_NAME", "(?:STREET|HOME|MAC)_ADDRESS", "US_(?:ITIN|PASSPORT|DRIVER_LICENSE|BANK_NUMBER|SOCIAL_SECURITY_NUMBER)", "SOCIAL_SECURITY_NUMBER", "UK_(?:NHS|NINO)", "PASSPORT_NUMBER", "DRIVERS?_LICENSE(?:_NUMBER)?",
  "MEDICAL_(?:LICENSE|RECORD_NUMBER)", "LICENSE_PLATE", "VEHICLE_IDENTIFICATION_NUMBER", "CREDIT_DEBIT_(?:NUMBER|CVV|EXPIRY)", "SWIFT_CODE", "(?:INTERNATIONAL_)?BANK_ACCOUNT_NUMBER", "BANK_ROUTING(?:_NUMBER)?", "AWS_(?:ACCESS|SECRET)_KEY",
].join("|")})(?:_\\d{1,3})?`;
const ONE_MORE = `(?:\\[${MORE_KINDS}\\]|<${MORE_KINDS}>)`;
const HIDDEN = "(?:redacted|masked|filtered|removed|hidden|omitted|elided|scrubbed|withheld)";
// Every part has a bound, because the text is whatever a model or a tool wrote.
const LABELS = `[[<{]{1,3}(?:[a-z]{1,20}[ _-])?${HIDDEN}(?:[ :_-][^[\\]<>(){},=]{0,80})?[\\]>}]{1,3}|\\((?:redacted|masked)\\)`;
const LABEL = new RegExp(LABELS, "i"), ONE_LABEL = new RegExp(`^(?:${LABELS})$`, "i"), KIND = new RegExp(`[[<{]{1,2}${KINDS}[\\]>}]{1,2}`), ONE_KIND = new RegExp(`^(?:[[<{]{1,2}${KINDS}[\\]>}]{1,2}|${ONE_MORE})$`), ANOTHER_KIND = new RegExp(`(?<![\\w\\])$])${ONE_MORE}(?!\\(|\\[(?!${MORE_KINDS}\\]))`);
/** Four mask characters in a row (Markdown uses up to three), a mask inside an address, crossed-out groups such as XXX-XX-1234 or ***-**-1234, or the bare word in capitals. */
const CROSSED_OUT = /[*•●█]{4}|(?<![\w*•●█])(?:[*•●█]{2,3}-[*•●█]{2,3}|[*•●█]{3})-\d{4}\b(?![*•●█])|\bREDACTED\b|\w[*•●█]{2,12}@|\bX{3,8}[ -]X{2,8}\b/;

/** Whether a mask replaced the whole value, so nobody can say what it was, not even its type. */
export function isMasked(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const text = value.trim();
  return !HASH.test(text) && (isWithheld(text) || ONE_LABEL.test(text) || ONE_KIND.test(text));
}
/** Whether a mask hides all or part of a text, or of any text in a JSON value. */
export function holdsMask(value: unknown, ignore?: IgnoreTree | null): boolean {
  if (typeof value === "string") return isMasked(value) || LABEL.test(value) || KIND.test(value) || ANOTHER_KIND.test(value) || CROSSED_OUT.test(value);
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return value.some((item, index) => {
    const inside = ignore ? ignoredInEntry(ignore, index) : undefined;
    return inside !== null && holdsMask(item, inside);
  });
  return Object.entries(value).some(([name, item]) => ignore?.get(name) !== null && holdsMask(item, ignore?.get(name)));
}
/** Whether a mask stands at this path or above it. It can replace an object, so a field below it is not absent. */
export function isMaskedAt(root: unknown, path: string): boolean {
  const names = path === "" ? [] : path.split(".");
  return Array.from({ length: names.length + 1 }, (_, count) => selectPath(root, names.slice(0, count).join("."))).some(({ found, value }) => found && isMasked(value));
}
/** For the older checks. Snapshots taken before masks were looked for keep the results they had. */
export const hidesArgument = (snapshot: Snapshot, root: unknown, path: string): boolean => {
  if (snapshot.toolInventory !== "reconciled") return false;
  const { found, value } = selectPath(root, path);
  return isMaskedAt(root, path) || found && holdsMask(value);
};
