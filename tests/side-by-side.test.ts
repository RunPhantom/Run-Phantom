import { expect, test } from "bun:test";
import { availableParallelism } from "node:os";
import { assertPassed, filesOf, runSideBySide, suites } from "./helpers/side-by-side";

test("every suite file is in one of the lists", async () => {
  const found = await Array.fromAsync(new Bun.Glob("**/*.suite.ts").scan({ cwd: import.meta.dir }));
  expect(found.map(file => file.replace(/\.suite\.ts$/, "").replaceAll("\\", "/")).sort()).toEqual([...suites.busy, ...suites.timed].flatMap(filesOf).sort());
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

// Starting a process costs far more on Windows, so fewer run at once there.
runSideBySide(suites.busy, process.platform === "win32" ? 3 : availableParallelism() + 1);
