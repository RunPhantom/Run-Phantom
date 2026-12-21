import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";

export interface RouteBenchmark { route: string; rounds: Array<{ p50: number; p95: number }> }
export interface StatsBenchmarkResult {
  runs: number;
  coldMs: number;
  routes: RouteBenchmark[];
  /** The same measurement with one span and one live event stored before every read, as while an agent streams. */
  live: RouteBenchmark[];
}

const RUNS = Number(process.argv[2]);
const BUDGET_MS = Number(process.argv[3]);
if (!(RUNS > 0 && BUDGET_MS > 0)) throw new Error("usage: stats-benchmark.ts <runs> <p95 budget ms>");
const SAMPLES = 30;
const ROUNDS = 3;
const LIVE_BUDGET_MS = 250;
const ROUTES = ["/api/overview?window=30d", "/api/overview?window=24h", "/api/runs?limit=100&sort=cost", "/api/runs?limit=100&status=failed", "/api/runs"];
/** What the shell and Home request again while a run is being captured. */
const LIVE_ROUTES = ["/api/runs?limit=8", "/api/overview?window=24h", "/api/overview?window=30d"];

const directory = mkdtempSync(path.join(tmpdir(), "rp-stats-perf-"));
process.env.RUNPHANTOM_DB_PATH = path.join(directory, "perf.db");
const { closeDb, getDrizzleDb, insertSpan } = await import("../../src/db");
const { createServer } = await import("../../src/server");
const { seedMetricsRuns } = await import("./metrics-seed");
let daemon: Awaited<ReturnType<typeof createServer>> | undefined;
try {
  seedMetricsRuns(getDrizzleDb().$client, { runs: RUNS, now: Date.now() });
  daemon = await createServer(0);
  const { server } = daemon;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const timed = async (route: string) => {
    const started = performance.now();
    const response = await fetch(`${origin}${route}`);
    await response.arrayBuffer();
    if (response.status !== 200) throw new Error(`${route} answered ${response.status}`);
    return performance.now() - started;
  };
  const measure = async (route: string, budgetMs: number, write: () => void = () => {}): Promise<RouteBenchmark> => {
    await timed(route);
    const rounds: RouteBenchmark["rounds"] = [];
    // Other processes on a shared machine can stall a whole round; a regression fails every round.
    while (rounds.length < ROUNDS && !rounds.some(round => round.p95 < budgetMs)) {
      const samples: number[] = [];
      for (let index = 0; index < SAMPLES; index++) { write(); samples.push(await timed(route)); }
      samples.sort((a, b) => a - b);
      rounds.push({ p50: samples[Math.floor(samples.length / 2)], p95: samples[Math.ceil(0.95 * samples.length) - 1] });
    }
    return { route, rounds };
  };
  const result: StatsBenchmarkResult = { runs: RUNS, coldMs: await timed(ROUTES[0]), routes: [], live: [] };
  for (const route of ROUTES) result.routes.push(await measure(route, BUDGET_MS));
  const client = getDrizzleDb().$client;
  const { id: streaming } = client.query("SELECT id FROM runs ORDER BY started_at DESC LIMIT 1").get() as { id: string };
  let written = 0;
  const stream = () => {
    const at = Date.now();
    insertSpan({ id: `live-${written++}`, run_id: streaming, parent_span_id: "root", name: "web_search", span_type: "TOOL_CALL", status: "OK", start_time_ms: at, end_time_ms: at + 5, duration_ms: 5 });
    client.query("INSERT INTO live_events(trace_id,type,content,timestamp) VALUES(?,'token','x',?)").run(streaming, at);
  };
  for (const route of LIVE_ROUTES) result.live.push(await measure(route, LIVE_BUDGET_MS, stream));
  console.log(JSON.stringify(result));
} finally {
  if (daemon) await daemon.close();
  else closeDb();
  rmSync(directory, { recursive: true, force: true });
}
process.exit(0);
