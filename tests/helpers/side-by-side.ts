import { expect, test } from "bun:test";
import path from "node:path";
import { compiledSources } from "./compiled-sources";
import { PORT_BLOCK } from "./free-port";
import { limit } from "./limit";

/**
 * Bun runs test files one after another, and together these took a third of the whole run while the machine had little to
 * do. Here each has a process of its own, and several run at once.
 *
 * To run one of them: `bun test --timeout 20000 ./tests/verification-backend.suite.ts`. The longest come first.
 */
const groups: Record<string, string[]> = {
  "short files 1": [
    "claims-migration", "state-dir-permissions", "evaluation-w3-storage", "coding-hooks-cli-messages", "prompt-registry", "evaluation-run-review-shapes", "team-storage-limits",
    "evaluation-candidates", "pricing-analytics", "coding-hooks-management", "team-import-boundary", "verification-flow-repair-backend", "run-outline-limit", "evaluation-w3-b-context",
    "evaluation-w3-g-judge", "runs-cli", "setup-command", "pricing-analytics-storage", "install-script",
  ],
  "short files 2": [
    "coding-hooks-replay-authority", "cli-dispatch", "prompt-registry-migration", "coding-hooks-projection", "external-evidence-supervisor", "typed-team-search", "review-queue-migration", "team-auth",
    "search-resources", "verification-source-build", "evaluation-core", "coding-hooks-context-v2-boundaries", "evaluation-library-evidence", "coding-hooks-context-v2", "evaluation-distributions",
    "team-evidence-client", "evidence-store", "saved-before-nested-redaction", "migration-cache", "pricing-analytics-api",
  ],
  "short files 3": [
    "evaluation-agents-sdk", "qualification/assembly-validation", "evaluation-w3-c-gate", "otlp-tag-source", "evaluation-incomplete-latest", "prompt-comparison-migration",
    "evaluation-w3-g-comparison-checks", "evaluation-run-review-examples", "evaluation-w3-a-text-pattern", "claude-permission-prompt", "review-queue-intake", "evaluation-w3-c-history",
    "evaluation-double-recording", "evaluation-run-review-table", "evaluation-run-review-rechecks", "evaluation-w3-a-stored-results", "evaluation-monitor", "finding-reader", "evaluation-w3-d-newest-run", "team-store",
    "evaluation-w3-d-dataset-routes",
  ],
  "short files with deadlines 1": [
    "coding-hooks-context-v2-native", "verification-snapshot-backend", "dev-lifecycle", "review-queue-backend", "evaluation-w3-b-spending", "evidence-api", "external-evidence-cli-worker",
    "review-queue-retention", "coding-hooks-owner",
  ],
  "short files with deadlines 2": [
    "team-http", "prompt-registry-team", "daemon-request-lifecycle", "coding-hooks-catalog", "verification-browser-backend", "team-review-queue-restart", "prompt-comparison-team-http",
    "team-fixture-lifecycle", "replay-processes", "external-evidence-worker", "native-qualification",
  ],
  "short files with deadlines 3": [
    "evaluation-w3-c-baselines", "qualification-browser-engines", "coding-hooks-cursor-runtime", "settings-data-api", "evaluation-run-review-judge",
    "evaluation-outdated-results", "verification-electron-terminal", "review-queue-server", "claims-store",
    "agent-chat-access",
  ],
  "short files with deadlines 4": [
    "saved-runs-client", "qualification/assembly-executor", "coding-hooks-cursor-process", "change-context-git-fixture", "live-detail-identity", "team-review-queue-http",
    "evaluation-w3-foundation", "playground-api", "external-evidence-installed-worker", "llm-error-reason", "claims-api", "acp-native-launcher", "prompt-comparison-local-http",
  ],
};
/** Short files share a process, as they do under `bun test`, so that not each of them pays for a start. */
export const filesOf = (suite: string): string[] => groups[suite] ?? [suite];
export const suites = {
  /** Computes on every core for minutes, at the lowest priority, so it only uses what the others leave. */
  exhaustive: "evaluation-tool-evidence",
  /** They compute, or start many processes. Nothing in them has to happen within a second or two. */
  busy: [
    "evaluation-w3-x-exec-command", "team-evidence-http", "evaluation-w3-e-daemon", "evaluation-w3-x-exec-result", "evaluation-play-cli", "evaluation-own-steps",
    "evaluation-w3-g-prompt-runs", "evaluation-w3-fix-loop-daemon", "evaluation-w3-d-batches", "evaluation-w3-x-exec-prove", "prompt-comparison-store", "evaluation-w3-c-invariants",
    "verification-source-vite", "short files 1", "short files 2", "short files 3", "upgrade-path-smoke", "evaluation-run-review-facts", "team-review-queue-store", "evaluation-w3-d-cli",
    "evaluation-w3-f-standing-checks", "evaluation-live-judge", "evaluation-live-review", "agent-definition-search", "evaluation-execution-store", "evaluation-w3-g-false-passes", "evaluation-execution-daemon", "replay-attribution",
    "product-identity-contract", "search-tag-populations", "team-evidence-schema", "evaluation-execution-coordinator", "prompt-comparison-providers",
    "evaluation-run-review-scenes", "evaluation-execution-runtime", "typed-tag-ingress", "evaluation-cli", "evaluation-release-cli", "evaluation-w3-c-regrade", "native-fixture-boundary",
  ],
  /** They mostly wait, but each step has a short deadline, often half a second. They only run beside each other, and beside the exhaustive one. */
  timed: [
    "daemon-start-errors", "evidence-delete-anchors", "evaluation-w3-e-conversations", "verification-change-context-backend", "uninstall-daemon", "native-fixture-process",
    "short files with deadlines 1", "short files with deadlines 2", "short files with deadlines 3", "short files with deadlines 4", "otlp-evidence", "verification-backend",
    "verification-source-backend", "pattern-search", "database-start-wait", "verification-business-backend", "verification-tauri", "verification-causal-backend", "review-queue-watch",
    "prompt-comparison-owner", "verification-electron", "prompt-comparison-coordinator", "agent-definition-http", "evidence-daemon-lifecycle",
    "guard-evidence-http", "evaluation-protected-boundaries", "capture-visibility-http",
  ],
};
/**
 * These run exactly as `bun test` runs a file itself: with its limit for each test, and without `--no-orphans`. With that flag
 * Bun adopts abandoned processes, and some of these files test what becomes of such a process.
 */
const plain = new Set([
  ...Object.keys(groups),
  "daemon-start-errors", "evaluation-play-cli", "evaluation-own-steps", "uninstall-daemon", "database-start-wait", "evaluation-execution-daemon", "replay-attribution",
  "product-identity-contract", "search-tag-populations", "team-evidence-schema", "evaluation-execution-coordinator", "prompt-comparison-providers", "evaluation-run-review-scenes",
  "evaluation-execution-runtime", "typed-tag-ingress", "evaluation-cli", "evaluation-release-cli", "evaluation-w3-c-regrade", "native-fixture-boundary", "evaluation-w3-e-conversations",
  "native-fixture-process", "pattern-search", "prompt-comparison-coordinator", "agent-definition-http", "evidence-daemon-lifecycle",
  "guard-evidence-http", "evaluation-protected-boundaries", "capture-visibility-http",
]);
const command = (suite: string) => !plain.has(suite) ? ["--no-orphans", "test", "--timeout", "20000"] : process.platform === "win32" ? ["test", "--timeout", "20000"] : ["test"];
/** Each of these starts many daemons at once, and each daemon has a time limit. All such files together come too close to it, and one after another they take a minute longer. */
const crowded = new Set(["evaluation-w3-x-exec-command", "evaluation-w3-x-exec-result", "evaluation-w3-x-exec-prove", "evaluation-w3-fix-loop-daemon", "evaluation-w3-d-batches", "evaluation-w3-d-cli"]);

const root = path.resolve(import.meta.dir, "../..");
// Files that ran before this one in the same process may have left their own settings behind.
const env = { ...process.env, ...compiledSources(), RUNPHANTOM_DB_PATH: undefined, RUNPHANTOM_SECRET_STORE_PATH: undefined, RUNPHANTOM_PORT: undefined, RUNPHANTOM_WORKSPACE_ID: undefined };

/** Long before the CI job ends, so that a suite that hangs is named and its output is shown. */
const LIMIT_MS = process.platform === "win32" ? 900_000 : 540_000;
/** No evidence is no pass: a file without tests, or one that ends its process early, also exits with 0. */
export function assertPassed(suite: string, code: number, signal: string | null, output: string, files = 1): void {
  expect(signal, `${suite} was stopped. Its output is above.`).toBeNull();
  expect(code, `${suite} failed. Its output is above.`).toBe(0);
  const count = (pattern: RegExp) => Number(pattern.exec(output)?.[1] ?? 0);
  expect(count(new RegExp(`^Ran (\\d+) tests? across ${files} files?\\.`, "m")), `${suite} did not report its tests`).toBeGreaterThan(0);
  // Windows has no local agents, so it skips two of these files as a whole.
  if (process.platform !== "win32") expect(count(/^ *(\d+) pass$/m), `${suite} skipped every test`).toBeGreaterThan(0);
}

async function run(suite: string): Promise<void> {
  const block = [...suites.busy, ...suites.timed].indexOf(suite) + 1;
  const child = Bun.spawn([process.execPath, ...command(suite), ...filesOf(suite).map(file => `./tests/${file}.suite.ts`)], { cwd: root, env: { ...env, [PORT_BLOCK]: String(block) }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: LIMIT_MS, killSignal: "SIGKILL" });
  const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  // Printed as a whole, so that the lines of two files never mix.
  console.log(output + errors);
  assertPassed(suite, code, child.signalCode, output + errors, filesOf(suite).length);
}
let exhaustive: Promise<void> | undefined;
/** Starts the exhaustive suite, or gives its result to whoever asks later. */
export function runExhaustive(): Promise<void> {
  if (!exhaustive) { exhaustive = run(suites.exhaustive); exhaustive.catch(() => { /* Its own test reports it. */ }); }
  return exhaustive;
}
/** The limit of a suite counts from its start. This one also covers the wait for a lane. */
export const WITH_WAIT_MS = 4 * LIMIT_MS;
/**
 * One test for each suite, at most `lanes` of them at once. Hosted Windows disks stall for seconds, the longer the more files
 * write at once, so there the plain ones run one after another.
 */
export function runSideBySide(names: readonly string[], lanes: number, underneath?: () => Promise<void>): void {
  const inLane = limit(lanes), inCrowd = limit(2), alone = names.filter(suite => process.platform === "win32" && plain.has(suite));
  // A crowded file waits without taking a lane.
  for (const suite of names) if (!alone.includes(suite)) test.concurrent(suite, () => { void underneath?.(); return crowded.has(suite) ? inCrowd(() => inLane(() => run(suite), true)) : inLane(() => run(suite)); }, WITH_WAIT_MS);
  for (const suite of alone) test(suite, () => run(suite), WITH_WAIT_MS);
}
