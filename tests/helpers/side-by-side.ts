import { expect, test } from "bun:test";
import path from "node:path";
import { limit } from "./limit";

/**
 * Bun runs test files one after another, and together these took a third of the whole run while the machine had little to
 * do. Here each has a process of its own, and several run at once.
 *
 * To run one of them: `bun test --timeout 20000 ./tests/verification-backend.suite.ts`. The longest come first.
 */
export const suites = {
  /** They compute, or start many processes. Nothing in them has to happen within a second or two. */
  busy: [
    "evaluation-tool-evidence", "evaluation-w3-x-exec-command", "team-evidence-http", "evaluation-w3-e-daemon", "evaluation-w3-x-exec-result",
    "evaluation-w3-g-prompt-runs", "evaluation-w3-fix-loop-daemon", "evaluation-w3-d-batches", "evaluation-w3-x-exec-prove", "prompt-comparison-store", "evaluation-w3-c-invariants", "verification-source-vite",
    "upgrade-path-smoke", "evaluation-run-review-facts", "team-review-queue-store", "evaluation-w3-d-cli", "evaluation-w3-f-standing-checks", "agent-definition-search",
    "evaluation-execution-store", "evaluation-w3-g-false-passes",
  ],
  /** They mostly wait, but each step has a short deadline, often half a second. They only run beside each other. */
  timed: [
    "evidence-delete-anchors", "verification-change-context-backend", "otlp-evidence", "verification-backend", "verification-source-backend", "verification-business-backend", "verification-tauri",
    "verification-causal-backend", "review-queue-watch", "prompt-comparison-owner", "verification-electron",
  ],
};
/** Each of these starts many daemons at once, and each daemon has a time limit. All such files together come too close to it, and one after another they take a minute longer. */
const crowded = new Set(["evaluation-w3-x-exec-command", "evaluation-w3-x-exec-result", "evaluation-w3-x-exec-prove", "evaluation-w3-fix-loop-daemon", "evaluation-w3-d-batches", "evaluation-w3-d-cli"]);

const root = path.resolve(import.meta.dir, "../..");
// Files that ran before this one in the same process may have left their own settings behind.
const env = { ...process.env, RUNPHANTOM_DB_PATH: undefined, RUNPHANTOM_SECRET_STORE_PATH: undefined, RUNPHANTOM_PORT: undefined, RUNPHANTOM_WORKSPACE_ID: undefined };

/** Long before the CI job ends, so that a suite that hangs is named and its output is shown. */
const LIMIT_MS = process.platform === "win32" ? 900_000 : 420_000;
/** No evidence is no pass: a file without tests, or one that ends its process early, also exits with 0. */
export function assertPassed(suite: string, code: number, signal: string | null, output: string): void {
  expect(signal, `${suite} was stopped. Its output is above.`).toBeNull();
  expect(code, `${suite} failed. Its output is above.`).toBe(0);
  const count = (pattern: RegExp) => Number(pattern.exec(output)?.[1] ?? 0);
  expect(count(/^Ran (\d+) tests? across 1 file/m), `${suite} did not report its tests`).toBeGreaterThan(0);
  // Windows has no local agents, so it skips two of these files as a whole.
  if (process.platform !== "win32") expect(count(/^ *(\d+) pass$/m), `${suite} skipped every test`).toBeGreaterThan(0);
}

async function run(suite: string): Promise<void> {
  const child = Bun.spawn([process.execPath, "--no-orphans", "test", "--timeout", "20000", `./tests/${suite}.suite.ts`], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: LIMIT_MS, killSignal: "SIGKILL" });
  const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  // Printed as a whole, so that the lines of two files never mix.
  console.log(output + errors);
  assertPassed(suite, code, child.signalCode, output + errors);
}
/** One test for each suite, at most `lanes` of them at once. */
export function runSideBySide(names: readonly string[], lanes: number): void {
  const inLane = limit(lanes), inCrowd = limit(2);
  // The limit counts from the start of the file. This one also covers the wait for a lane. A crowded file waits without taking one.
  for (const suite of names) test.concurrent(suite, () => crowded.has(suite) ? inCrowd(() => inLane(() => run(suite), true)) : inLane(() => run(suite)), 4 * LIMIT_MS);
}
