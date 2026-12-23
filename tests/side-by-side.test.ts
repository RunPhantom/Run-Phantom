import { expect, test } from "bun:test";
import { availableParallelism } from "node:os";
import path from "node:path";

/**
 * Files that mostly wait, or that use several processes anyway. Bun runs test files one after another, so together they
 * took a third of the whole run while the machine had little to do. Here each has a process of its own, and several run
 * at once. Files that measure time or load stay `*.test.ts` files, which run alone.
 *
 * To run one of them: `bun test --timeout 20000 ./tests/verification-backend.suite.ts`. The longest come first.
 */
const suites = [
  "evaluation-tool-evidence", "evaluation-w3-x-exec-command", "evaluation-w3-x-exec-result", "evaluation-w3-fix-loop-daemon", "team-evidence-http", "evidence-delete-anchors",
  "verification-change-context-backend", "evaluation-w3-e-daemon", "evaluation-w3-g-prompt-runs", "verification-backend", "otlp-evidence", "evaluation-w3-d-batches", "evaluation-w3-prompt-fill", "prompt-comparison-store", "evaluation-w3-c-invariants", "verification-source-vite",
  "upgrade-path-smoke",
  "verification-source-backend", "verification-business-backend", "verification-tauri", "verification-causal-backend", "review-queue-watch", "prompt-comparison-owner", "verification-electron",
];
/** Starting a process costs far more on Windows, so fewer run at once there. */
const lanes = process.platform === "win32" ? 2 : availableParallelism() + 1;

let free = lanes;
const waiting: Array<() => void> = [];
async function inLane(work: () => Promise<void>): Promise<void> {
  if (free > 0) free--; else await new Promise<void>(resolve => { waiting.push(resolve); });
  try { await work(); } finally { const next = waiting.shift(); if (next) next(); else free++; }
}

const root = path.resolve(import.meta.dir, "..");
// Files that ran before this one in the same process may have left their own settings behind.
const env = { ...process.env, RUNPHANTOM_DB_PATH: undefined, RUNPHANTOM_SECRET_STORE_PATH: undefined, RUNPHANTOM_PORT: undefined, RUNPHANTOM_WORKSPACE_ID: undefined };

test("every suite file is in the list", async () => {
  const found = await Array.fromAsync(new Bun.Glob("**/*.suite.ts").scan({ cwd: import.meta.dir }));
  expect(found.map(file => file.replace(/\.suite\.ts$/, "").replaceAll("\\", "/")).sort()).toEqual([...suites].sort());
});

for (const suite of suites) test.concurrent(suite, () => inLane(async () => {
  const child = Bun.spawn([process.execPath, "--no-orphans", "test", "--timeout", "20000", `./tests/${suite}.suite.ts`], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  // Printed as a whole, so that the lines of two files never mix.
  console.log(output + errors);
  expect(code, `${suite} failed. Its output is above.`).toBe(0);
}), 900_000);
