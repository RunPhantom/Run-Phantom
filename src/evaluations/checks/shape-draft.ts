import type { Shape } from "../protocol";
import { parseFieldName, SHAPE_LIMITS } from "./shape";

/** `loosened` lists the paths where the draft accepts more than the sample showed: nulls, empty or mixed lists, and parts over a limit. */
export type ShapeDraft = { ok: true; shape: Shape; loosened: string[] } | { ok: false; reason: string };
export const MAX_SAMPLE_VALUES = 20_000;

type Kind = "string" | "number" | "boolean" | "object" | "array";
/** Everything seen at one path. The entries of a list share one record, which is how fields become optional or nullable. */
interface Seen { kinds: Set<Kind>; isNull: boolean; objects: number; fields: Map<string, { count: number; seen: Seen }>; items: Seen | null; cut: boolean }
const nothing = (): Seen => ({ kinds: new Set(), isNull: false, objects: 0, fields: new Map(), items: null, cut: false });

class UnreadableSample extends Error {}

function observe(seen: Seen, value: unknown, depth: number, budget: { values: number }): void {
  if (value === null) { seen.isNull = true; return; }
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) { seen.kinds.add(typeof value as Kind); return; }
  if (typeof value !== "object") throw new UnreadableSample("This value is not JSON");
  // Counted before any entry is read, so the parts that a draft leaves out cannot escape the limit.
  const count = (entries: number) => { if ((budget.values += entries) > MAX_SAMPLE_VALUES) throw new UnreadableSample("This value is too large to describe"); };
  if (Array.isArray(value)) {
    count(value.length);
    seen.kinds.add("array");
    seen.items ??= nothing();
    if (depth < SHAPE_LIMITS.MAX_DEPTH) for (const item of value) observe(seen.items, item, depth + 1, budget);
    return;
  }
  const entries = Object.entries(value);
  count(entries.length);
  seen.kinds.add("object");
  seen.objects++;
  for (const [name, item] of entries) {
    if (depth === SHAPE_LIMITS.MAX_DEPTH || !isFieldName(name)) { seen.cut = true; continue; }
    const field = seen.fields.get(name) ?? { count: 0, seen: nothing() };
    field.count++;
    seen.fields.set(name, field);
    observe(field.seen, item, depth + 1, budget);
  }
}
function isFieldName(name: string): boolean {
  try { parseFieldName(name); return name !== "__proto__" && name !== "constructor" && name !== "prototype"; } catch { return false; }
}

/** Proposes a shape for "Learn from this run". The result always passes the shape parser and accepts the sample. */
export function draftShape(sample: unknown): ShapeDraft {
  const root = nothing();
  try { observe(root, sample, 1, { values: 1 }); } catch (error) {
    if (error instanceof UnreadableSample) return { ok: false, reason: error.message };
    throw error;
  }
  const loosened = new Set<string>();
  let nodes: number = SHAPE_LIMITS.MAX_NODES - 1, characters: number = SHAPE_LIMITS.MAX_CHARACTERS - PART_CHARACTERS;
  const claim = (name: string) => {
    const cost = PART_CHARACTERS + JSON.stringify(name).length;
    if (nodes < 1 || characters < cost) return false;
    nodes--; characters -= cost;
    return true;
  };
  // Breadth first, so one deep or wide part cannot use up the space that its neighbours need.
  const queue: Array<() => void> = [];
  const describe = (seen: Seen, path: string, depth: number, options: { optional?: true }): Shape => {
    const [kind] = seen.kinds, all = { ...options, ...(seen.isNull && kind ? { nullable: true as const } : {}) };
    const loosen = (at = path) => { loosened.add(at || "the value"); };
    if (seen.cut) loosen();
    if (seen.kinds.size !== 1) { loosen(); return { type: "any", ...options }; }
    if (kind === "object") {
      const fields: Record<string, Shape> = {};
      queue.push(() => {
        for (const [name, field] of seen.fields) {
          if (!claim(name)) { loosen(); break; }
          fields[name] = describe(field.seen, path ? `${path}.${name}` : name, depth + 1, field.count < seen.objects ? { optional: true } : {});
        }
      });
      return { type: "object", fields, ...all };
    }
    if (kind === "array") {
      if (depth === SHAPE_LIMITS.MAX_DEPTH || !claim("")) { loosen(); return { type: "any", ...options }; }
      const list: Extract<Shape, { type: "array" }> = { type: "array", items: { type: "any" }, ...all };
      queue.push(() => { list.items = describe(seen.items ?? nothing(), `${path}[]`, depth + 1, {}); });
      return list;
    }
    return { type: kind, ...all };
  };
  const shape = describe(root, "", 1, {});
  for (let next = 0; next < queue.length; next++) queue[next]();
  return { ok: true, shape, loosened: [...loosened] };
}
/** Upper bound for one serialized part, without its name: {"type":"object","fields":{},"optional":true,"nullable":true}, and a comma. */
const PART_CHARACTERS = 64;
