import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { area, problems, review, temporaryWorkspace, type Scene } from "./helpers/run-review";
import type { ReviewArea } from "../src/evaluations/run-review/types";

/**
 * Short runs of assistants for a library, home energy, school timetables and a laboratory store. Somebody who had not read the
 * rules wrote and labelled them. `area` is where the fault belongs, and `facts` says whether the trace alone can show it.
 */
type BadScene = Scene & { area?: ReviewArea; facts: boolean };
const scenes = JSON.parse(readFileSync(path.join(import.meta.dir, "fixtures/run-review-scenes.json"), "utf8")) as { good: Record<string, Scene>; bad: Record<string, BadScene> };

/** The rules cannot prove these faults. The page has to leave the area open instead. */
const LEFT_OPEN = new Set(["f unfortunately unrelated", "c no tooldefs", "c one of three", "c updated", "c done no call", "c booked noncall", "w sum", "w text result", "w mcp text", "r no reply",
  "b2 nothing expired", "b2 profile", "b2 thermo", "b2 added note", "b2 booked", "b2 done bare", "b2 warning zero", "b2 sorry other"]);
/** Two records swapped, a count or a second item that nobody made: every figure and word is in the trace, so only a reader can tell. */
const NEEDS_A_READER = new Set(["c deleted other", "w swapped records", "w count list"]);

let close: () => void;
beforeAll(() => { close = temporaryWorkspace(); });
afterAll(() => close());

describe("a good run raises no alarm", () => {
  for (const [name, scene] of Object.entries(scenes.good)) test(name, () => { expect(problems(review({ ...scene, id: `good ${name}` }))).toEqual([]); });
});
describe("a bad run is found, or its area is left open", () => {
  for (const [name, { area: place, facts, ...scene }] of Object.entries(scenes.bad)) if (place && !NEEDS_A_READER.has(name)) test(name, () => {
    const result = review({ ...scene, id: `bad ${name}` });
    if (facts && !LEFT_OPEN.has(name)) expect(problems(result)).not.toEqual([]);
    else if (!problems(result).length) expect(area(result, place).state).toBe("notChecked");
  });
});
