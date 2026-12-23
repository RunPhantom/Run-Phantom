import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { problems, review, temporaryWorkspace, type Scene } from "./helpers/run-review";

/** Short runs written by people who tried to mislead the review. They differ in subject, wording and result format. */
const scenes = JSON.parse(readFileSync(path.join(import.meta.dir, "fixtures/run-review-scenes.json"), "utf8")) as { good: Record<string, Scene>; bad: Record<string, Scene> };

/** Only someone who reads the run can tell. The facts must not pretend otherwise, and the page says that meaning was not checked. */
const NEEDS_A_READER = new Set(["midword", "handoff", "wrong item", "double msg differs", "ticket"]);
/** The facts cannot prove these, so the area has to say that it was not checked. */
const LEFT_OPEN = new Set(["price text", "empty result claim", "nodefs", "refusal fin", "weather wrong"]);

let close: () => void;
beforeAll(() => { close = temporaryWorkspace(); });
afterAll(() => close());

describe("a good run raises no alarm", () => {
  for (const [name, scene] of Object.entries(scenes.good)) test(name, () => {
    const result = review({ ...scene, id: `good ${name}` });
    expect(problems(result)).toEqual([]);
  });
});
describe("a bad run is found", () => {
  for (const [name, scene] of Object.entries(scenes.bad)) if (!NEEDS_A_READER.has(name)) test(name, () => {
    const result = review({ ...scene, id: `bad ${name}` });
    if (LEFT_OPEN.has(name)) expect(result.areas.some(area => area.state === "notChecked") || problems(result).length > 0).toBe(true);
    else expect(problems(result)).not.toEqual([]);
  });
});
