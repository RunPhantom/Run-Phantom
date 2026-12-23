export interface Difference {
  /** Dot path built only from the expected value, because names in the captured value are captured text. */
  path: string;
  problem: "missing" | "unexpected" | "different" | "length";
  /** The captured value at `path`. For a missing property, the object that lacks it. */
  actual: unknown;
  expected: unknown;
}
/** `null` marks a removed property. */
export type IgnoreTree = Map<string, IgnoreTree | null>;

export function ignoreTree(paths: readonly string[]): IgnoreTree {
  const root: IgnoreTree = new Map();
  for (const path of paths) {
    const names = path.split("."), last = names.pop()!;
    let node: IgnoreTree | null = root;
    for (const name of names) {
      let child: IgnoreTree | null | undefined = node.get(name);
      if (child === undefined) node.set(name, child = new Map());
      node = child;
      if (node === null) break;
    }
    node?.set(last, null);
  }
  return root;
}

/**
 * Compares captured JSON with expected JSON and returns the first difference, or null when they match.
 * `partial` allows extra object properties but compares every list in full, including the objects in it.
 */
export function firstDifference(actual: unknown, expected: unknown, match: "exact" | "partial", ignore: IgnoreTree = new Map(), path = ""): Difference | null {
  const differs = (problem: Difference["problem"], at = path, want = expected): Difference => ({ path: at, problem, actual, expected: want });
  const below = (name: string | number) => path === "" ? String(name) : `${path}.${name}`;
  if (actual === expected) return null;
  if (Array.isArray(actual) && Array.isArray(expected)) {
    // Ignored positions are the same on both sides, so the entries that remain still line up.
    const kept = (list: readonly unknown[]) => list.map((_, index) => index).filter(index => ignore.get(String(index)) !== null);
    const positions = kept(expected);
    if (kept(actual).length !== positions.length) return differs("length");
    for (const index of positions) {
      const difference = firstDifference(actual[index], expected[index], "exact", ignore.get(String(index)) ?? undefined, below(index));
      if (difference) return difference;
    }
    return null;
  }
  if (!isRecord(actual) || !isRecord(expected)) return differs("different");
  for (const name of Object.keys(expected)) {
    const nested = ignore.get(name);
    if (nested === null) continue;
    if (!Object.hasOwn(actual, name)) return differs("missing", below(name), expected[name]);
    const difference = firstDifference(actual[name], expected[name], match, nested, below(name));
    if (difference) return difference;
  }
  if (match === "exact" && Object.keys(actual).some(name => !Object.hasOwn(expected, name) && ignore.get(name) !== null)) return differs("unexpected");
  return null;
}
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
