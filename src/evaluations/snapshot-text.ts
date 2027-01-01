import { hasDuplicateJsonKeys } from "../json-keys";
import { isMeasured, isSensitiveKey } from "../verification/redaction";
import { redactText } from "../verification/serialization";
import { isCardRecord } from "./card-records";
import { EVALUATION_LIMITS as L, UNAVAILABLE_EVIDENCE } from "./protocol";

const encoder = new TextEncoder();
export function bytes(value: string): number { return encoder.encode(value).byteLength; }
export function clipped(value: string, max: number): string {
  if (bytes(value) <= max) return value;
  let end = Math.min(value.length, max);
  while (end > 0 && bytes(value.slice(0, end)) > max) end = Math.floor(end * .9);
  return value.slice(0, end);
}
type IsHarmless = (key: string, value: unknown) => boolean;
type CleanText = { value: string | null; redacted: boolean; truncated: boolean };
/** Whether a field with this name is taken for a credential, whatever it holds. */
export function isSensitiveName(key: string): boolean {
  return isSensitiveKey(key) || ["__proto__", "prototype", "constructor"].includes(key) || redactText(key) !== key;
}
function secretStructure(value: unknown, isHarmless?: IsHarmless, depth = 0, budget = { nodes: 0 }): boolean {
  if (depth > 16 || ++budget.nodes > 5000) return true;
  if (typeof value === "string") return redactText(value) !== value || UNAVAILABLE_EVIDENCE.test(value);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, inner]) => isSensitiveName(key) && !isMeasured(key, inner) && !isHarmless?.(key, inner) || secretStructure(inner, isHarmless, depth + 1, budget));
}
/** What JSON can start with. Most texts are words, and the error for each of them takes longer than everything else here. */
const JSON_START = /^\s*(?:[[{"\d-]|true|false|null)/;
function sensitiveJsonText(text: string, isHarmless?: IsHarmless): boolean {
  if (!JSON_START.test(text)) return false;
  const parsed: unknown = JSON.parse(text);
  if (secretStructure(parsed, isHarmless)) return true;
  if (!parsed || typeof parsed !== "object" || !hasDuplicateJsonKeys(text)) return false;
  // JSON.parse drops overwritten values, but frozen input and output retain the original text.
  let strings = 0;
  for (const [, literal, colon] of text.matchAll(/("[^"\\]*(?:\\[\s\S][^"\\]*)*")(\s*:)?/g)) {
    if (++strings > 5000) return true;
    const decoded = JSON.parse(literal) as string;
    if (colon ? isSensitiveName(decoded) : secretStructure(decoded)) return true;
  }
  return false;
}
export function sanitizeSnapshotText(value: unknown): CleanText { return cleanText(value); }
/** For a model judge only. Never save, share or quote what this returns. */
export const sanitizeJudgeText = (value: unknown): CleanText => cleanText(value, isCardRecord);
function cleanText(value: unknown, isHarmless?: IsHarmless): CleanText {
  if (typeof value !== "string") return { value: null, redacted: false, truncated: false };
  if (bytes(value) > L.MAX_PAYLOAD_BYTES) return { value: null, redacted: false, truncated: true };
  let sensitive = redactText(value) !== value;
  try { sensitive ||= sensitiveJsonText(value, isHarmless); } catch { /* plain text is a supported payload */ }
  if (sensitive) return { value: "[REDACTED]", redacted: true, truncated: false };
  if (UNAVAILABLE_EVIDENCE.test(value)) return { value: null, redacted: /\[REDACTED\]|__REDACTED__/i.test(value), truncated: true };
  const bounded = clipped(value, L.MAX_TEXT_BYTES);
  return { value: bounded, redacted: false, truncated: bounded !== value };
}
export function sanitizeInput(value: unknown): string | null {
  const safe = sanitizeSnapshotText(value);
  return safe.redacted || safe.truncated ? null : safe.value;
}
