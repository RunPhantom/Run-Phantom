import { isSensitiveKey, redactNestedText } from "../../verification/serialization";

/** Takes the place of a hidden value. The judge must not take the gap for a fault of the agent. */
export const WITHHELD = "(hidden from this review only, the tool received the real value)";
const PLACEHOLDER = /\[REDACTED\]|__REDACTED__/gi, MAX_DEPTH = 40;
/** `"password":` inside a text, also where the text is JSON within JSON and its quotes are escaped. */
const FIELD = /(\\{0,31}["'])([A-Za-z][\w .-]{0,63})\1\s{0,4}:\s{0,4}/g;

/** Where a value that begins here ends. A quote closes a text only when it is escaped as often as the one that opened it. */
function endOfValue(text: string, from: number): number {
  const open = /^(\\{0,31})(["'])/.exec(text.slice(from, from + 40));
  if (open) {
    for (let at = text.indexOf(open[2], from + open[0].length); at >= 0; at = text.indexOf(open[2], at + 1)) {
      let slashes = 0;
      while (text[at - 1 - slashes] === "\\" && at - 1 - slashes >= from + open[0].length) slashes++;
      if (slashes === open[1].length) return at + 1;
    }
    return text.length;
  }
  if (text[from] === "[" || text[from] === "{") {
    const close = text[from] === "[" ? "]" : "}";
    for (let at = from, depth = 0; at < text.length; at++) if (text[at] === text[from]) depth++; else if (text[at] === close && --depth === 0) return at + 1;
    return text.length;
  }
  const plain = /^[^,}\]\s"'\\]{1,2000}/.exec(text.slice(from, from + 2000));
  return from + (plain?.[0].length ?? 0);
}
function maskText(text: string, note: string): string {
  let out = "", kept = 0;
  FIELD.lastIndex = 0;
  for (let match = FIELD.exec(text); match; match = FIELD.exec(text)) {
    const from = match.index + match[0].length;
    // The value of a harmless field may be JSON with a secret of its own, so the search goes on inside it.
    if (!isSensitiveKey(match[2])) continue;
    const to = endOfValue(text, from);
    if (to === from) continue;
    const quote = /^\\{0,31}["']/.exec(text.slice(from, from + 40))?.[0] ?? match[1];
    out += text.slice(kept, from) + quote + note + quote;
    kept = FIELD.lastIndex = to;
  }
  return redactNestedText(out + text.slice(kept)).replace(PLACEHOLDER, () => note);
}
/** Hides keys, passwords and similar values wherever they stand in what is about to be sent. `note` takes their place. */
export function mask<T>(value: T, note = WITHHELD, depth = 0): T {
  if (typeof value === "string") return maskText(value, note) as T;
  if (!value || typeof value !== "object") return value;
  if (depth > MAX_DEPTH) return note as T;
  if (Array.isArray(value)) return value.map(item => mask(item, note, depth + 1)) as T;
  const named = (value as Record<string, unknown>).name ?? (value as Record<string, unknown>).key, secret = typeof named === "string" && isSensitiveKey(named);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, item !== null && typeof item !== "boolean" && (isSensitiveKey(key) || key === "value" && secret) ? note : mask(item, note, depth + 1)])) as T;
}
