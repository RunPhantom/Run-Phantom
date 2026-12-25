import { expect, test } from "bun:test";
import { availableParallelism } from "node:os";
import { assertPassed, filesOf, runExhaustive, runSideBySide, suites, WITH_WAIT_MS } from "./helpers/side-by-side";

// Bun starts this file when no other one is at work. Starting a process costs far more on Windows, so fewer run at once there.
const windows = process.platform === "win32";
runSideBySide(suites.timed, windows ? 3 : 6, windows ? undefined : runExhaustive);

// Bun waits for everything above before a test that is not concurrent, and starts nothing below until it has ended.
test("every suite file is in one of the lists", async () => {
  const found = await Array.fromAsync(new Bun.Glob("**/*.suite.ts").scan({ cwd: import.meta.dir }));
  expect(found.map(file => file.replace(/\.suite\.ts$/, "").replaceAll("\\", "/")).sort()).toEqual([suites.exhaustive, ...suites.busy, ...suites.timed].flatMap(filesOf).sort());
});

test("a suite that proves nothing does not pass", () => {
  const summary = " 2 pass\n 1 skip\n 0 fail\nRan 3 tests across 1 file. [5.00ms]\n";
  assertPassed("whole", 0, null, summary);
  assertPassed("group", 0, null, summary.replace("1 file", "3 files"), 3);
  expect(() => { assertPassed("group", 0, null, summary.replace("1 file", "2 files"), 3); }).toThrow("group did not report its tests");
  expect(() => { assertPassed("failed", 1, null, summary); }).toThrow("failed failed");
  expect(() => { assertPassed("hanging", 137, "SIGKILL", summary); }).toThrow("hanging was stopped");
  expect(() => { assertPassed("early", 0, null, "(pass) first [1.00ms]\n"); }).toThrow("early did not report its tests");
  expect(() => { assertPassed("empty", 0, null, " 0 pass\n 0 fail\nRan 0 tests across 1 file. [5.00ms]\n"); }).toThrow("empty did not report its tests");
});

runSideBySide(windows ? [suites.exhaustive, ...suites.busy] : suites.busy, windows ? 3 : availableParallelism() + 1);
if (!windows) test.concurrent(suites.exhaustive, runExhaustive, WITH_WAIT_MS);
