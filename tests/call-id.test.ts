import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { isCallId, newCallId } from "../src/call-id";
import { _clearReplayTraces, getReplayTraces, setReplayTrace } from "../src/replay-map";

test("a call ID is a valid random UUID in form, and no other UUID is taken for one", () => {
  const ids = Array.from({ length: 200 }, newCallId);
  expect(new Set(ids).size).toBe(200);
  for (const id of ids) { expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/); expect(isCallId(id)).toBe(true); }
  for (let index = 0; index < 2_000; index++) expect(isCallId(randomUUID())).toBe(false);
  const changed = `${ids[0].slice(0, -1)}${ids[0].endsWith("0") ? "1" : "0"}`;
  for (const id of ["", "own", changed, ids[0].slice(1)]) expect(isCallId(id)).toBe(false);
});
test("the traces of a call are remembered however many other IDs arrive after it", () => {
  _clearReplayTraces();
  const call = newCallId(); setReplayTrace(call, "first");
  for (let index = 0; index < 1_500; index++) setReplayTrace(`other-${index}`, "other");
  setReplayTrace(call, "second");
  expect(getReplayTraces(call)).toEqual(["first", "second"]);
  _clearReplayTraces(); expect(getReplayTraces(call)).toEqual([]);
});
