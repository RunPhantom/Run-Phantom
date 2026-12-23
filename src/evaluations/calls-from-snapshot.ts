import { EVALUATION_LIMITS as L, type CallExpectation, type CallsRule, type Snapshot } from "./protocol";
import { callsCheck } from "./checks/calls";
import { EVERY_ENTRY } from "./checks/json-difference";
import { shown } from "./checks/parsing";
import { evidenceLoss, isAfter, toolInventory, type TimedCall } from "./checks/tool-evidence";
import { EvaluationError } from "./validation-primitives";

export type ArgumentChoice = "exact" | "partial" | "none";
export type CallsDraft = { ok: true; rule: CallsRule } | { ok: false; reason: string };
/** Paths that differ between two runs with the same input, for the call at each position. */
export type ChangingPaths = readonly (readonly string[])[];

/** Turns the calls of a good run into a tool path check, or says why this run cannot give one. */
export function callsFromSnapshot(snapshot: Snapshot, { order, args, ignore = [] }: { order: CallsRule["order"]; args: ArgumentChoice; ignore?: ChangingPaths }): CallsDraft {
  const refuse = (reason: string): CallsDraft => ({ ok: false, reason });
  const inventory = toolInventory(snapshot);
  if (inventory.gap !== null) return refuse(inventory.gap);
  const { calls } = inventory;
  if (calls.some(call => call.sameCallAs)) return refuse("Two steps of this run may describe one call, so its path is unclear.");
  if (!calls.length) return refuse("This run called no tools.");
  if (calls.length > L.MAX_EXPECTED_CALLS) return refuse(`This run made ${calls.length} tool calls. A tool path holds at most ${L.MAX_EXPECTED_CALLS}.`);
  if (order === "same") {
    const unclear = calls.findIndex((call, index) => index > 0 && !isAfter(call, calls[index - 1]));
    if (unclear > 0) return refuse(`${shown(calls[unclear - 1].name)} and ${shown(calls[unclear].name)} overlap, so their order is unclear. Use any order instead.`);
  }
  const unreadable = args === "none" ? undefined : calls.find(call => evidenceLoss(call.arguments) !== null);
  if (unreadable) return refuse(`The arguments of ${shown(unreadable.name)} ${evidenceLoss(unreadable.arguments)}. Compare names only instead.`);
  const expected = calls.map((call, index): CallExpectation => args === "none" ? { name: call.name }
    : { name: call.name, args: { match: args, value: call.arguments!.value, ...(ignore[index]?.length ? { ignore: [...ignore[index]] } : {}) } });
  try { return { ok: true, rule: callsCheck.parse({ kind: "calls", order, extra: "forbid", calls: expected }) }; }
  catch (error) {
    if (error instanceof EvaluationError) return refuse(`${error.message.replace(/\.$/, "")}. Compare names only instead.`);
    throw error;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const MAX_PATHS = 20;
/** Adds the paths that differ. Returns false when a change stands under a name that no path can write. */
function differing(a: unknown, b: unknown, path: string, found: string[]): boolean {
  if (path && Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    // Paths into the entries keep the rest of them compared. Without a full set of paths, the whole list is left out.
    const inside: string[] = [], named = a.map((entry, index) => differing(entry, b[index], `${path}.${EVERY_ENTRY}`, inside)).every(Boolean);
    found.push(...named && new Set(inside).size <= MAX_PATHS ? new Set(inside) : [path]);
    return true;
  }
  if (isRecord(a) && isRecord(b)) {
    let named = true;
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const [left, right] = [Object.hasOwn(a, key) ? a[key] : undefined, Object.hasOwn(b, key) ? b[key] : undefined];
      if (!key || key.includes(".")) { if (JSON.stringify(left) !== JSON.stringify(right)) named = false; }
      else if (!differing(left, right, path ? `${path}.${key}` : key, found)) named = false;
    }
    return named;
  }
  if (path && JSON.stringify(a) !== JSON.stringify(b)) found.push(path);
  return true;
}
/**
 * Values such as request IDs change on every run. Two runs with the same input and the same tools in the same order show
 * which ones. Any other pair says nothing about single calls, so it gives no paths.
 */
export function changingPaths(good: Snapshot, other: Snapshot): string[][] {
  const [a, b] = [toolInventory(good).calls, toolInventory(other).calls];
  if (!a || !b || a.length !== b.length || a.some((call, index) => call.name !== b[index].name)) return [];
  return a.map((call, index) => {
    const found: string[] = [];
    if ([call, b[index]].every((item: TimedCall) => evidenceLoss(item.arguments) === null)) differing(call.arguments!.value, b[index].arguments!.value, "", found);
    return [...new Set(found)].slice(0, MAX_PATHS);
  });
}
