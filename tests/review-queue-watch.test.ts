import { expect, test } from "bun:test";
import { ReviewRequestError } from "../app/src/components/review-queues/client";
import { watchIntake } from "../app/src/components/review-queues/intake-watch";
import { parseId } from "../src/evaluations/validation";
import type { IntakeOptions, IntakePreview, IntakeReceipt } from "../src/review-queues/protocol";

const options: IntakeOptions = { scope: "errors", samplePercent: 25, limit: 2 };
const candidate = (runId: string) => ({ runId, runName: runId, fingerprint: "a".repeat(64), status: "failed" as const });
const preview = (runId: string): IntakePreview => ({
  queueSlots: 99, scanned: 1, inScope: 1, sampled: 1, queued: 0, unavailable: 0, deferred: 0, candidates: [candidate(runId)],
});

test("an overflowing burst stops before reading or writing and cannot restart itself", () => {
  const calls: string[] = [];
  const watcher = watchIntake("queue", options, {
    previewIntake: async () => { calls.push("preview"); return preview("ignored"); },
    addIntake: async () => { calls.push("write"); return { itemIds: ["ignored"], alreadyQueued: 0 }; },
  }, {
    onSaved: async () => { calls.push("saved"); },
    onStop: (message, failed) => calls.push(failed ? message : "stopped"),
  });
  watcher.receive(Array.from({ length: 101 }, (_, i) => "run-" + i));
  watcher.receive(["later"]);
  watcher.stop("manual stop");
  expect(calls).toEqual(["Too many updates. Preview recent runs to catch up."]);
});

test("a stop while reading checks cancellation even if the response ignores the abort signal", async () => {
  const incoming = Promise.withResolvers<IntakePreview>();
  const started = Promise.withResolvers<AbortSignal>();
  let writes = 0;
  const watcher = watchIntake("queue", options, {
    previewIntake: (_id, _batch, signal) => { started.resolve(signal); return incoming.promise; },
    addIntake: async () => { writes++; return { itemIds: ["ignored"], alreadyQueued: 0 }; },
  }, { onSaved: async () => {}, onStop: () => {} });
  watcher.receive(["one"]);
  const signal = await started.promise;
  watcher.stop();
  incoming.resolve(preview("one"));
  await incoming.promise;
  expect(signal.aborted).toBe(true);
  expect(writes).toBe(0);
});

test("coalesce duplicate updates, serialize batches and shrink the next budget after a receipt", async () => {
  const writing = Promise.withResolvers<void>();
  const receipt = Promise.withResolvers<IntakeReceipt>();
  const stopped = Promise.withResolvers<string>();
  const requests: IntakeOptions[] = [], totals: number[] = [];
  const watcher = watchIntake("queue", options, {
    previewIntake: async (_id, batch) => { requests.push(batch); return preview(batch.runIds![0]!); },
    addIntake: async (_id, _batch, chosen) => {
      if (chosen[0]!.runId === "one") { writing.resolve(); return receipt.promise; }
      return { itemIds: ["second"], alreadyQueued: 0 };
    },
  }, {
    onSaved: async total => { totals.push(total); },
    onStop: message => stopped.resolve(message),
  });
  watcher.receive(["one", "one"]);
  await writing.promise;
  watcher.receive(["two"]);
  watcher.receive(["two", "three"]);
  expect(requests).toEqual([{ ...options, runIds: ["one"] }]);
  receipt.resolve({ itemIds: ["first"], alreadyQueued: 0 });
  expect(await stopped.promise).toBe("Draft limit reached.");
  expect(requests).toEqual([{ ...options, runIds: ["one"] }, { ...options, limit: 1, runIds: ["two", "three"] }]);
  expect(totals).toEqual([1, 2]);
});

test("a capacity refusal stops the session without submitting a draft", async () => {
  const stopped = Promise.withResolvers<string>();
  let writes = 0;
  const watcher = watchIntake("queue", options, {
    previewIntake: async () => ({ ...preview("one"), queueSlots: 0, candidates: [] }),
    addIntake: async () => { writes++; return { itemIds: ["ignored"], alreadyQueued: 0 }; },
  }, { onSaved: async () => {}, onStop: message => stopped.resolve(message) });
  watcher.receive(["one"]);
  expect(await stopped.promise).toContain("Queue full");
  expect(writes).toBe(0);
});

const stale = () => new ReviewRequestError("The sample changed. Preview again before adding drafts.", 409, "stale_preview");

test("a run that changes before the save is sampled again with the rest of its batch", async () => {
  const stopped = Promise.withResolvers<string>();
  const requests: IntakeOptions[] = [], totals: number[] = [];
  let refusals = 0;
  const watcher = watchIntake("queue", options, {
    previewIntake: async (_id, batch) => { requests.push(batch); return { ...preview("one"), candidates: batch.runIds!.map(candidate) }; },
    addIntake: async (_id, _batch, chosen) => {
      if (!refusals++) { watcher.receive(["two"]); throw stale(); }
      return { itemIds: chosen.map(choice => choice.runId), alreadyQueued: 0 };
    },
  }, { onSaved: async total => { totals.push(total); }, onStop: message => stopped.resolve(message) });
  watcher.receive(["one", "two"]);
  expect(await stopped.promise).toBe("Draft limit reached.");
  expect(requests.map(request => [...request.runIds!].sort())).toEqual([["one", "two"], ["one", "two"]]);
  expect(totals).toEqual([2]);
});

test("a run that keeps changing stops the watch after a few attempts and reports that nothing was saved", async () => {
  const stopped = Promise.withResolvers<[string, boolean]>();
  let attempts = 0;
  const watcher = watchIntake("queue", options, {
    previewIntake: async () => preview("busy"),
    addIntake: async () => { attempts++; throw stale(); },
  }, { onSaved: async () => {}, onStop: (message, failed) => stopped.resolve([message, failed]) });
  watcher.receive(["busy"]);
  expect(await stopped.promise).toEqual(["The sample changed. Preview again before adding drafts.", true]);
  expect(attempts).toBe(4);
});

test("an ID the server would reject cannot end the watch or hold back the other runs", async () => {
  const stopped = Promise.withResolvers<string>();
  const requests: IntakeOptions[] = [];
  const watcher = watchIntake("queue", { ...options, limit: 1 }, {
    previewIntake: async (_id, batch) => { requests.push(batch); return preview("good"); },
    addIntake: async () => ({ itemIds: ["saved"], alreadyQueued: 0 }),
  }, { onSaved: async () => {}, onStop: message => stopped.resolve(message) });
  const refused = [null, " ", "x".repeat(129), "nul" + String.fromCharCode(0), "[REDACTED]", "job token=abc123"];
  for (const id of refused) expect(() => parseId(id)).toThrow();
  watcher.receive([...refused, "good"]);
  expect(await stopped.promise).toBe("Draft limit reached.");
  expect(requests.map(request => request.runIds)).toEqual([["good"]]);
});
