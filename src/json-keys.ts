const QUOTE = 34, BACKSLASH = 92, COLON = 58, OPEN_OBJECT = 123, CLOSE_OBJECT = 125, OPEN_ARRAY = 91, CLOSE_ARRAY = 93;
const SPACE = /\s/;

/** Detect duplicate keys after JSON syntax validation, including escaped key aliases. */
export function hasDuplicateJsonKeys(text: string): boolean {
  const stack: Array<Set<string> | null> = [];
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === OPEN_OBJECT) stack.push(new Set());
    else if (code === OPEN_ARRAY) stack.push(null);
    else if (code === CLOSE_OBJECT || code === CLOSE_ARRAY) stack.pop();
    else if (code === QUOTE) {
      const start = index;
      index = closingQuote(text, start + 1);
      let next = index + 1;
      while (next < text.length && text.charCodeAt(next) !== COLON && SPACE.test(text[next])) next++;
      if (text.charCodeAt(next) === COLON) {
        const keys = stack[stack.length - 1];
        const written = text.slice(start + 1, index), key = written.includes("\\") ? JSON.parse(`"${written}"`) as string : written;
        if (keys?.has(key)) return true;
        keys?.add(key);
      }
    }
  }
  return false;
}

/**
 * Whether a JSON escape in the text could spell part of a lowercase dotted key, or a
 * backslash that starts another escape layer. Other escapes, such as the ones in
 * terminal colours, cannot, so the text needs no character-by-character decoding.
 */
export function mayEscapeKeyCharacter(raw: string): boolean {
  return /\\u00(?:2e|5[cf]|6[1-9a-f]|7[0-9a])/i.test(raw);
}

/** Captured prompts are single strings of many kilobytes, so jump between quotes instead of visiting every character. */
function closingQuote(text: string, from: number): number {
  for (let quote = text.indexOf('"', from); quote >= 0; quote = text.indexOf('"', quote + 1)) {
    let slashes = 0;
    while (quote - slashes > from && text.charCodeAt(quote - slashes - 1) === BACKSLASH) slashes++;
    if (slashes % 2 === 0) return quote;
  }
  return text.length;
}
