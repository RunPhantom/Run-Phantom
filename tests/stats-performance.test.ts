import { expect, test } from "bun:test";
import path from "node:path";
import type { StatsBenchmarkResult } from "./fixtures/stats-benchmark";

const RUNS = 5_000;
// Hosted Windows runners come in two speeds. Best-round p95 for the slowest route was 123 ms on one and 164, 178 and
// 204 ms on the other (Windows CI runs 50705404164, 50705271376, 50901478210, 50901484079); Linux measured 98-119 ms.
// Each budget leaves about a quarter over the slowest measurement, so a real regression still fails on both.
const BUDGET_MS = process.platform === "win32" ? 250 : 150;

// A separate process keeps the benchmark's store, cache and response garbage out of the shared test process, where it
// slowed later timing-sensitive native fixtures (tests/verification-change-context.test.ts) past their deadlines.
test(`overview and run list stay under ${BUDGET_MS} ms at p95, and under 250 ms during live capture, over ${RUNS.toLocaleString()} runs`, async () => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures", "stats-benchmark.ts"), String(RUNS), String(BUDGET_MS)], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ exitCode, stderr: exitCode ? stderr : "" }).toEqual({ exitCode: 0, stderr: "" });
  const result = JSON.parse(stdout.trim().split("\n").pop()!) as StatsBenchmarkResult;
  const format = (value: number) => `${value.toFixed(1)}ms`;
  const summary = (items: StatsBenchmarkResult["routes"]) => items.map(({ route, rounds }) =>
    `${route} ${rounds.map(round => `p50 ${format(round.p50)} p95 ${format(round.p95)}`).join(" | ")}`).join("; ");
  console.log(`Stats benchmark (${result.runs} runs): cold 30d overview ${format(result.coldMs)}; ${summary(result.routes)}; one span written before each read: ${summary(result.live)}`);
  expect(result.routes.map(item => item.route)).toHaveLength(5);
  for (const { route, rounds } of result.routes) expect({ route, best: Math.min(...rounds.map(round => round.p95)) < BUDGET_MS }).toEqual({ route, best: true });
  // Recomputing every run after each write took 365 to 920 ms at p50 here; recomputing only the written run takes under 100 ms.
  expect(result.live.map(item => item.route)).toHaveLength(3);
  for (const { route, rounds } of result.live) expect({ route, best: Math.min(...rounds.map(round => round.p95)) < 250 }).toEqual({ route, best: true });
  expect(result.coldMs).toBeLessThan(3_000);
}, 180_000);
