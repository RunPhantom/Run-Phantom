import { selectPath } from "../../verification/state-select";
import type { Snapshot } from "../protocol";
import { isWithheld } from "../tool-response";
import type { IgnoreTree } from "./json-difference";

/** Hashes can stand for a masked value, but a tool also returns hashes of its own, so here they are read as written. */
const HASH = /^(?:(?:md5|sha\d{1,3})[:=-])?[0-9a-f]{32,128}$/i;
/** What common redaction tools write in place of a personal value. Upper case only, because lower case can be code. */
const KINDS = `(?:${[
  "PII", "PHI", "NRP", "PERSON", "(?:(?:PERSON|FIRST|LAST|MIDDLE|FULL|GIVEN|FAMILY|USER|CUSTOMER|PATIENT)_)?NAME", "SURNAME", "USERNAME", "EMAIL(?:_ADDRESS)?", "(?:PHONE|FAX|MOBILE)(?:_NUMBER)?", "(?:STREET_|HOME_|MAC_|IP_)?ADDRESS", "LOCATION",
  "(?:US_)?(?:SSN|ITIN|SOCIAL_SECURITY_NUMBER)", "(?:US_|UK_)?(?:PASSPORT|DRIVER_LICENSE|DRIVERS_LICENSE|NATIONAL_ID|TAX_ID|NHS|NINO)(?:_NUMBER)?", "MEDICAL_(?:LICENSE|RECORD_NUMBER)", "LICENSE_PLATE", "VEHICLE_IDENTIFICATION_NUMBER",
  "(?:CREDIT_|DEBIT_|CREDIT_DEBIT_)?CARD(?:_NUMBER)?", "CREDIT_DEBIT_(?:NUMBER|CVV|EXPIRY)", "CVV", "IBAN(?:_CODE)?", "SWIFT_CODE", "(?:INTERNATIONAL_)?(?:US_)?BANK_(?:ACCOUNT_|ROUTING_)?NUMBER", "BANK_ROUTING", "ACCOUNT_NUMBER", "CRYPTO",
  "DATE_TIME", "DATE_OF_BIRTH", "DOB", "PASSWORD", "(?:AWS_)?(?:ACCESS_KEY|SECRET_KEY)", "API_KEY", "SECRET", "TOKEN",
].join("|")})(?:_\\d{1,3})?`;
const HIDDEN = "(?:redacted|masked|filtered|removed|hidden|omitted|elided|scrubbed|withheld)";
// Every part has a bound, because the text is whatever a model or a tool wrote.
const LABELS = `[[<{]{1,3}(?:[a-z]{1,20}[ _-])?${HIDDEN}(?:[ :_-][^[\\]<>(){},=]{0,80})?[\\]>}]{1,3}|\\((?:redacted|masked)\\)`;
const LABEL = new RegExp(LABELS, "i"), ONE_LABEL = new RegExp(`^(?:${LABELS})$`, "i"), KIND = new RegExp(`[[<{]{1,2}${KINDS}[\\]>}]{1,2}`), ONE_KIND = new RegExp(`^[[<{]{1,2}${KINDS}[\\]>}]{1,2}$`);
/** Four mask characters in a row (Markdown uses up to three), a mask inside an address, crossed-out groups such as XXX-XX-1234 or ***-**-1234, or the bare word in capitals. */
const CROSSED_OUT = /[*•●█]{4}|[*•●█]{2,3}-[*•●█]{2,3}-|[*•●█]{3}-\d{4}\b|\bREDACTED\b|\w[*•●█]{2,12}@|\bX{3,8}[ -]X{2,8}\b/;

/** Whether a mask replaced the whole value, so nobody can say what it was, not even its type. */
export function isMasked(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const text = value.trim();
  return !HASH.test(text) && (isWithheld(text) || ONE_LABEL.test(text) || ONE_KIND.test(text));
}
/** Whether a mask hides all or part of a text, or of any text in a JSON value. */
export function holdsMask(value: unknown, ignore?: IgnoreTree | null): boolean {
  if (typeof value === "string") return isMasked(value) || LABEL.test(value) || KIND.test(value) || CROSSED_OUT.test(value);
  if (typeof value !== "object" || value === null) return false;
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
