import { redactText, sanitizeWithReport } from "../verification/serialization";
import { STEP_VALUE_LIMITS } from "./step-value-limits";
import { EVALUATION_LIMITS as L, UNAVAILABLE_EVIDENCE } from "./protocol";

export class EvaluationError extends Error {
  constructor(message: string, public readonly status = 400) { super(message.slice(0, L.MAX_REASON)); this.name = "EvaluationError"; }
}
export const unsafe = new Set(["__proto__", "constructor", "prototype"]);
const encoder = new TextEncoder();
export function error(message: string): never { throw new EvaluationError(message); }
export function array(value: unknown, label: string, max: number, min = 0): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length < min || value.length > max) error(`${label} requires ${min} to ${max} entries`);
  const out: unknown[] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (key !== "length" && (typeof key !== "string" || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) error(`${label} requires ordinary JSON arrays`);
  }
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor || !("value" in descriptor)) error(`${label} cannot contain accessors or holes`);
    out.push(descriptor.value);
  }
  return out;
}
export function object(value: unknown, label = "value"): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return error(`${label} must be an object`);
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value))) return error(`${label} must be a plain object`);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || unsafe.has(key)) error(`${label} contains an unsupported key`);
    if (!("value" in Object.getOwnPropertyDescriptor(value, key)!)) error(`${label} cannot contain accessors`);
  }
  return value as Record<string, unknown>;
}
/** Names an unknown field only when it is a word. One with digits may be a key that was pasted in the wrong place, and errors are logged and sent to agents. */
export function fields(value: Record<string, unknown>, allowed: readonly string[], label = "value"): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) error(`${label} has an unsupported field${/^[A-Za-z_]{1,24}$/.test(key) ? ` "${key}"` : ""}. It can have ${allowed.join(", ")}`);
}
export function boundedText(value: unknown, label: string, max: number = L.MAX_NAME, empty = false): string {
  if (typeof value !== "string" || value.length > max || (!empty && !value.trim())) return error(`${label} must be ${empty ? "a" : "a nonempty"} string of at most ${max} characters`);
  if (value.includes("\0")) error(`${label} cannot contain a NUL character`);
  return value;
}
export function parseId(value: unknown): string {
  const id = boundedText(value, "ID", 128);
  if (redactText(id) !== id || UNAVAILABLE_EVIDENCE.test(id)) error("ID contains credentials or unavailable data");
  return id;
}
export function parseVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return error("version must be a positive integer");
  return value;
}
export function number(value: unknown, label: string, integer = false): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || (integer && !Number.isSafeInteger(value))) return error(`${label} must be a finite nonnegative ${integer ? "integer" : "number"}`);
  return value;
}
function safeJson(value: unknown, depth = 0, budget = { nodes: 0 }): void {
  if (depth > 8 || ++budget.nodes > 500) error("expected value exceeds its structure limit");
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "string") { boundedText(value, "expected value", L.MAX_EXPECTED, true); return; }
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    for (const item of array(value, "expected array", 500)) safeJson(item, depth + 1, budget);
    return;
  }
  const obj = object(value, "expected value");
  for (const key of Object.keys(obj)) { boundedText(key, "expected key", 128); safeJson(obj[key], depth + 1, budget); }
}
export function expectation(value: unknown): void {
  safeJson(value);
  if (JSON.stringify(value).length > L.MAX_EXPECTED) error("expected value exceeds its size limit");
  const safe = sanitizeWithReport(value, { limits: STEP_VALUE_LIMITS });
  if (safe.redacted || safe.truncation || UNAVAILABLE_EVIDENCE.test(JSON.stringify(value))) error("expected values cannot contain credentials or unavailable data");
}
export function isToolName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= L.MAX_NAME && value === value.trim()
    && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) && encoder.encode(value).byteLength <= L.MAX_NAME;
}
export function toolName(value: unknown): string {
  if (!isToolName(value)) return error("Tool names must be nonempty, unpadded single lines of at most 128 UTF-8 bytes");
  expectation(value);
  return value;
}
const KEY = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const KEY_RULE = "needs 1 to 64 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit";
export const isStableKey = (value: unknown): value is string => typeof value === "string" && KEY.test(value);
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value).sort()) out[key] = canonical((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}
export const canonicalJson = (value: unknown): string => JSON.stringify(canonical(value));
