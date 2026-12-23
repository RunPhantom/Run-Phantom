import { expect, test } from "bun:test";
import { availableParallelism } from "node:os";
import path from "node:path";
import { limit } from "./helpers/limit";

/**
 * Files that mostly wait, or that use several processes anyway. Bun runs test files one after another, so together they
 * took a third of the whole run while the machine had little to do. Here each has a process of its own, and several run
 * at once. Files that measure time or load stay `*.test.ts` files, which run alone.
 *
 * To run one of them: `bun test --timeout 20000 ./tests/verification-backend.suite.ts`. The longest come first.
 */
const suites = [
  "evaluation-tool-evidence", "evaluation-w3-x-exec-command", "team-evidence-http", "evidence-delete-anchors", "verification-change-context-backend", "evaluation-w3-e-daemon",
  "evaluation-w3-x-exec-result", "evaluation-w3-g-prompt-runs", "evaluation-w3-fix-loop-daemon", "verification-backend", "otlp-evidence", "evaluation-w3-d-batches", "evaluation-w3-x-exec-prove",
  "prompt-comparison-store", "evaluation-w3-c-invariants", "verification-source-vite", "upgrade-path-smoke",
  "verification-source-backend", "verification-business-backend", "verification-tauri", "verification-causal-backend", "review-queue-watch", "prompt-comparison-owner", "verification-electron",
];
/** Each of these starts many daemons at once, and each daemon has a time limit. All such files together come too close to it, and one after another they take a minute longer. */
const crowded = new Set(["evaluation-w3-x-exec-command", "evaluation-w3-x-exec-result", "evaluation-w3-x-exec-prove", "evaluation-w3-fix-loop-daemon", "evaluation-w3-d-batches"]);

/** Starting a process costs far more on Windows, so fewer run at once there. */
const inLane = limit(process.platform === "win32" ? 3 : availableParallelism() + 1), inCrowd = limit(2);

const root = path.resolve(import.meta.dir, "..");
// Files that ran before this one in the same process may have left their own settings behind.
const env = { ...process.env, RUNPHANTOM_DB_PATH: undefined, RUNPHANTOM_SECRET_STORE_PATH: undefined, RUNPHANTOM_PORT: undefined, RUNPHANTOM_WORKSPACE_ID: undefined };

test("every suite file is in the list", async () => {
  const found = await Array.fromAsync(new Bun.Glob("**/*.suite.ts").scan({ cwd: import.meta.dir }));
  expect(found.map(file => file.replace(/\.suite\.ts$/, "").replaceAll("\\", "/")).sort()).toEqual([...suites].sort());
});

/** Long before the CI job ends, so that a suite that hangs is named and its output is shown. */
const LIMIT_MS = process.platform === "win32" ? 900_000 : 420_000;
/** No evidence is no pass: a file without tests, or one that ends its process early, also exits with 0. */
function assertPassed(suite: string, code: number, signal: string | null, output: string): void {
  expect(signal, `${suite} was stopped. Its output is above.`).toBeNull();
  expect(code, `${suite} failed. Its output is above.`).toBe(0);
  const count = (pattern: RegExp) => Number(pattern.exec(output)?.[1] ?? 0);
  expect(count(/^Ran (\d+) tests? across 1 file/m), `${suite} did not report its tests`).toBeGreaterThan(0);
  // Windows has no local agents, so it skips two of these files as a whole.
  if (process.platform !== "win32") expect(count(/^ *(\d+) pass$/m), `${suite} skipped every test`).toBeGreaterThan(0);
}

test("a suite that proves nothing does not pass", () => {
  const summary = " 2 pass\n 1 skip\n 0 fail\nRan 3 tests across 1 file. [5.00ms]\n";
  assertPassed("whole", 0, null, summary);
  expect(() => { assertPassed("failed", 1, null, summary); }).toThrow("failed failed");
  expect(() => { assertPassed("hanging", 137, "SIGKILL", summary); }).toThrow("hanging was stopped");
  expect(() => { assertPassed("early", 0, null, "(pass) first [1.00ms]\n"); }).toThrow("early did not report its tests");
  expect(() => { assertPassed("empty", 0, null, " 0 pass\n 0 fail\nRan 0 tests across 1 file. [5.00ms]\n"); }).toThrow("empty did not report its tests");
});

const run = async (suite: string) => {
  const child = Bun.spawn([process.execPath, "--no-orphans", "test", "--timeout", "20000", `./tests/${suite}.suite.ts`], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: LIMIT_MS, killSignal: "SIGKILL" });
  const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  // Printed as a whole, so that the lines of two files never mix.
  console.log(output + errors);
  assertPassed(suite, code, child.signalCode, output + errors);
};
// The limit counts from the start of the file. This one also covers the wait for a lane. A crowded file waits without taking one.
for (const suite of suites) test.concurrent(suite, () => crowded.has(suite) ? inCrowd(() => inLane(() => run(suite), true)) : inLane(() => run(suite)), 4 * LIMIT_MS);
