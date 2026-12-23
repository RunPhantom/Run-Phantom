import { isSensitiveKey, redactText } from "../../verification/serialization";

/** Takes the place of a hidden value. The judge must not take the gap for a fault of the agent. */
export const WITHHELD = "(hidden from this review only, the tool received the real value)";
const PLACEHOLDER = /\[REDACTED\]|__REDACTED__/gi;
/** `"password": "x"` inside a text, also where the text is JSON within JSON and its quotes are escaped. */
const QUOTED_FIELD = /(\\{0,7}["'])([A-Za-z][\w .-]{0,63})\1(\s{0,4}:\s{0,4})(?:(\\{0,7}["'])((?:(?!\4)[^\n]){1,2000}?)\4|(-?\d[\d.]{0,40}))/g;

function maskText(text: string): string {
  const fields = text.replace(QUOTED_FIELD, (all, quote: string, key: string, colon: string, open: string | undefined) => isSensitiveKey(key) ? `${quote}${key}${quote}${colon}${open ?? ""}${WITHHELD}${open ?? ""}` : all);
  return redactText(fields).replace(PLACEHOLDER, WITHHELD);
}
/** Hides keys, passwords and similar values wherever they stand in what is about to be sent. */
export function mask<T>(value: T): T {
  if (typeof value === "string") return maskText(value) as T;
  if (Array.isArray(value)) return value.map(item => mask(item)) as T;
  if (!value || typeof value !== "object") return value;
  const named = (value as Record<string, unknown>).name ?? (value as Record<string, unknown>).key, secret = typeof named === "string" && isSensitiveKey(named);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "value" && secret && (typeof item === "string" || typeof item === "number") ? WITHHELD : mask(item)])) as T;
}
