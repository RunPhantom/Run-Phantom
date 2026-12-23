/** The tool's own name after a complete namespace, such as `mcp__billing__` or `billing.`, or null when none is stated. */
function ownName(name: string): string | null {
  return (/^mcp__.+?__(.+)$/.exec(name) ?? (name.startsWith("mcp__") ? null : /^.+(?:__|[./:])(.+)$/.exec(name)))?.[1] ?? null;
}
/** Whether one name is the other under a namespace, such as `mcp__billing__issue_refund` for `issue_refund`. */
export function inNamespace(left: string, right: string): boolean {
  const [short, long] = left.length < right.length ? [left, right] : [right, left];
  if (short === long) return true;
  const before = short.length > 0 && long.endsWith(short) ? long.slice(0, -short.length) : "";
  // Semantic Kernel writes `Orders-issue_refund`. Within a name in one style, as in `bulk-refund`, a hyphen is only a space.
  return /(?:__|[./:])$/.test(before) || before.endsWith("-") && /^[^-]*(?:_|\p{Ll}\p{Lu})[^-]*$/u.test(short);
}
const plain = (value: string) => value.replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_|_$/g, "").toLowerCase();
/** Names that can mean one tool end in the same word, so a long list has to be compared only with these. */
export const lastWord = (name: string) => plain(name).replace(/^.*_/, "");
/**
 * Whether a requested name can mean the other tool. Providers rewrite the separators they do not accept, so
 * `billing_issue_refund` can be `issue_refund` on a billing server. Only a complete namespace rules that out: the tool
 * behind `mcp__billing__issue_refund` is `issue_refund`, never `refund`.
 */
export function couldMean(requested: string, name: string): boolean {
  if (requested === name || inNamespace(requested, name)) return true;
  const [short, long] = plain(requested).length < plain(name).length ? [requested, name] : [name, requested];
  const tail = plain(short), whole = plain(long), own = ownName(long);
  if (!tail) return false;
  return tail === whole || whole.endsWith(`_${tail}`) && (own === null || tail.length >= plain(own).length);
}
/** Whether a name in a response can stand for the tool. A shorter word, such as `refund` for `issue_refund`, is only a word. */
export function mayName(mention: string, name: string): boolean {
  return mention.length >= name.length && couldMean(mention, name);
}
/** Whether the calls appear in the expected order. Expected calls without a recorded one are skipped. */
export function inOrder(names: readonly string[], expected: readonly string[]): boolean {
  let at = 0;
  return names.every(name => {
    while (at < expected.length && expected[at] !== name) at++;
    return at++ < expected.length;
  });
}
