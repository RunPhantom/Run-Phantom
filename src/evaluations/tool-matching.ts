/**
 * Whether two names can mean one tool. Models may see a tool under its server's namespace, such as
 * `mcp__billing__issue_refund`, while its own span records the short name.
 */
export function sameTool(left: string, right: string): boolean {
  const [short, long] = left.length < right.length ? [left, right] : [right, left];
  return short === long || short.length > 0 && long.endsWith(short) && /(?:__|[./:])$/.test(long.slice(0, -short.length));
}
/** Whether the calls appear in the expected order. Expected calls without a recorded one are skipped. */
export function inOrder(names: readonly string[], expected: readonly string[]): boolean {
  let at = 0;
  return names.every(name => {
    while (at < expected.length && expected[at] !== name) at++;
    return at++ < expected.length;
  });
}
