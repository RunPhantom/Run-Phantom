import { hasDuplicateJsonKeys } from "../json-keys";
import { isSensitiveKey } from "../verification/redaction";
import { redactText, type SerializationLimits } from "../verification/serialization";
import { EVALUATION_LIMITS as L, UNAVAILABLE_EVIDENCE } from "./protocol";

/** Tool inputs and results stay on this computer and are bounded in bytes, so a long page or a list of 101 rows is no reason to drop them. */
export const STEP_VALUE_LIMITS: SerializationLimits = { characters: L.MAX_TEXT_BYTES, text: L.MAX_TEXT_BYTES, error: L.MAX_TEXT_BYTES, items: 5000, keys: 5000, nodes: 5000, depth: 16 };
const encoder = new TextEncoder();
export function bytes(value: string): number { return encoder.encode(value).byteLength; }
export function clipped(value: string, max: number): string {
  if (bytes(value) <= max) return value;
  let end = Math.min(value.length, max);
  while (end > 0 && bytes(value.slice(0, end)) > max) end = Math.floor(end * .9);
  return value.slice(0, end);
}
function sensitiveKey(key: string): boolean {
  return isSensitiveKey(key) || ["__proto__", "prototype", "constructor"].includes(key) || redactText(key) !== key;
}
function secretStructure(value: unknown, depth = 0, budget = { nodes: 0 }): boolean {
  if (depth > 16 || ++budget.nodes > 5000) return true;
  if (typeof value === "string") return redactText(value) !== value || UNAVAILABLE_EVIDENCE.test(value);
  if (!value || typeof value !== "object") return false;
  return Object.keys(value).some(key => sensitiveKey(key) || secretStructure((value as Record<string, unknown>)[key], depth + 1, budget));
}
/** What JSON can start with. Most texts are words, and the error for each of them takes longer than everything else here. */
const JSON_START = /^\s*(?:[[{"\d-]|true|false|null)/;
function sensitiveJsonText(text: string): boolean {
  if (!JSON_START.test(text)) return false;
  const parsed: unknown = JSON.parse(text);
  if (secretStructure(parsed)) return true;
  if (!parsed || typeof parsed !== "object" || !hasDuplicateJsonKeys(text)) return false;
  // JSON.parse drops overwritten values, but frozen input and output retain the original text.
  let strings = 0;
  for (const [, literal, colon] of text.matchAll(/("[^"\\]*(?:\\[\s\S][^"\\]*)*")(\s*:)?/g)) {
    if (++strings > 5000) return true;
    const decoded = JSON.parse(literal) as string;
    if (colon ? sensitiveKey(decoded) : secretStructure(decoded)) return true;
  }
  return false;
}
export function sanitizeSnapshotText(value: unknown): { value: string | null; redacted: boolean; truncated: boolean } {
  if (typeof value !== "string") return { value: null, redacted: false, truncated: false };
  if (bytes(value) > L.MAX_PAYLOAD_BYTES) return { value: null, redacted: false, truncated: true };
  let sensitive = redactText(value) !== value;
  try { sensitive ||= sensitiveJsonText(value); } catch { /* plain text is a supported payload */ }
  if (sensitive) return { value: "[REDACTED]", redacted: true, truncated: false };
  if (UNAVAILABLE_EVIDENCE.test(value)) return { value: null, redacted: /\[REDACTED\]|__REDACTED__/i.test(value), truncated: true };
  const bounded = clipped(value, L.MAX_TEXT_BYTES);
  return { value: bounded, redacted: false, truncated: bounded !== value };
}
export function sanitizeInput(value: unknown): string | null {
  const safe = sanitizeSnapshotText(value);
  return safe.redacted || safe.truncated ? null : safe.value;
}
