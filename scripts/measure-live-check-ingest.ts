/**
 * Compares how long the daemon takes to accept runs with live checks off and with ten on. Run it on an idle machine:
 *   bun scripts/measure-live-check-ingest.ts burst|steady [pairs] [control]
 * "burst" sends 500 runs to a quiet daemon. "steady" sends them while 500 earlier runs are still waiting to be checked,
 * which is the harder case. Both sides use one daemon and one growing database, and the order inside a pair alternates.
 * On Linux it also prints the processor time of the daemon's own thread, which moves less than the clock does.
 * "control" leaves the checks off on both sides. What it reports is how far the measurement itself moves on this machine.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createSocket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { StandingCheck } from "../src/evaluations/protocol";

const RUNS = 500, CHECKS = 10;
const RULES = [{ kind: "errors", max: 0 }, { kind: "tools", operation: "required", names: ["lookup_order"] }, { kind: "output", operation: "contains", value: "refund" }, { kind: "budget", metric: "totalTokens", max: 50_000 }];
const attribute = (key: string, value: string | number) => ({ key, value: typeof value === "string" ? { stringValue: value } : { intValue: String(value) } });
const nanos = (ms: number) => String(BigInt(ms) * 1_000_000n);
const freePort = () => new Promise<number>((resolve, reject) => { const socket = createSocket(); socket.once("error", reject); socket.listen(0, "127.0.0.1", () => { const { port } = socket.address() as { port: number }; socket.close(() => { resolve(port); }); }); });

function run(index: number): string {
  const traceId = (index + 1).toString(16).padStart(32, "0"), start = Date.now(), root = "00000000000000ff";
  const text = "The order was paid by card and shipped the same day. ".repeat(20);
  const span = (slot: number, name: string, attributes: unknown[], parentSpanId?: string) => ({ traceId, spanId: slot === 0 ? root : slot.toString(16).padStart(16, "0"), parentSpanId, name, kind: 1,
    startTimeUnixNano: nanos(start + slot * 10), endTimeUnixNano: nanos(start + (slot === 0 ? 100 : slot * 10 + 5)), status: { code: 1 }, attributes });
  const spans = [span(0, "Answer", [attribute("runphantom.span.kind", "agent_root"), attribute("gen_ai.agent.name", "support-agent"), attribute("runphantom.input", "Refund my order"), attribute("runphantom.output", `Your refund is on its way. ${text}`)]),
    ...[1, 2, 3, 4].map(slot => span(slot, "lookup_order", [attribute("ai.operationId", "ai.toolCall"), attribute("ai.toolCall.name", "lookup_order"), attribute("ai.toolCall.args", '{"orderId":"4471"}'), attribute("ai.toolCall.result", JSON.stringify({ text }))], root)),
    ...[5, 6, 7].map(slot => span(slot, "chat", [attribute("ai.operationId", "ai.generateText"), attribute("ai.response.text", text), attribute("gen_ai.usage.input_tokens", 800), attribute("gen_ai.usage.output_tokens", 90)], root))];
  return JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] });
}

const steady = process.argv[2] === "steady", pairs = Number(process.argv[3] ?? 8), control = process.argv[4] === "control";
const home = mkdtempSync(path.join(tmpdir(), "rp-ingest-")), port = await freePort(), base = `http://127.0.0.1:${port}`;
const daemon = Bun.spawn(["bun", path.join(import.meta.dir, "../src/index.ts"), "serve"], { env: { ...process.env, HOME: home, RUNPHANTOM_DB_PATH: path.join(home, "workspace.db"), RUNPHANTOM_PORT: String(port) }, stdout: "ignore", stderr: "inherit" });
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => { daemon.kill(); rmSync(home, { recursive: true, force: true }); process.exit(1); });
const api = `${base}/api/evaluations/standing-checks`;
async function send<T>(method: string, url: string, body?: string): Promise<T> {
  const reply = await fetch(url, { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body }) });
  if (!reply.ok) throw new Error(await reply.text());
  return reply.json() as Promise<T>;
}
/** Milliseconds that the thread which accepts runs has used so far. The kernel counts in hundredths of a second. */
function threadTime(): number {
  const [, fields] = readFileSync(`/proc/${daemon.pid}/task/${daemon.pid}/stat`, "utf8").split(") ");
  return fields.split(" ").slice(11, 13).reduce((sum, ticks) => sum + Number(ticks) * 10, 0);
}
let next = 0;
async function ingest(requests?: number[]): Promise<number> {
  const bodies = Array.from({ length: RUNS }, () => run(next++)), started = performance.now();
  for (const body of bodies) {
    const sent = performance.now();
    await send("POST", `${base}/v1/traces`, body);
    requests?.push(performance.now() - sent);
  }
  return performance.now() - started;
}
async function turn(enabled: boolean): Promise<void> {
  for (const { name, agent, rules, revision, id } of await send<StandingCheck[]>("GET", api)) await send("PUT", `${api}/${id}`, JSON.stringify({ name, agent, rules, enabled, expectedRevision: revision }));
}
async function settled(): Promise<void> {
  const [{ id }] = await send<StandingCheck[]>("GET", api);
  while ((await send<{ waiting: number }>("GET", `${api}/${id}/trend?days=1`)).waiting) await Bun.sleep(100);
}
const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b), last = sorted.length - 1; return (sorted[Math.floor(last / 2)] + sorted[Math.ceil(last / 2)]) / 2; };
try {
  for (let attempt = 0; !await fetch(`${base}/health`).then(response => response.ok, () => false); attempt++) {
    if (attempt > 200) throw new Error("The daemon did not start");
    await Bun.sleep(50);
  }
  for (let index = 0; index < CHECKS; index++) await send("POST", api, JSON.stringify({ name: `Check ${index}`, agent: null, enabled: false, rules: RULES }));
  await ingest();
  const times = { off: [] as number[], on: [] as number[] };
  const hasThreadTime = existsSync(`/proc/${daemon.pid}/task`), thread = { off: [] as number[], on: [] as number[] };
  const latency = { off: [] as number[], on: [] as number[] };
  for (let pair = 0; pair < pairs; pair++) for (const side of pair % 2 ? ["on", "off"] as const : ["off", "on"] as const) {
    await turn(!control && side === "on");
    if (steady) { await ingest(); await Bun.sleep(2_050); }
    const before = hasThreadTime ? threadTime() : 0;
    times[side].push(await ingest(latency[side]));
    if (hasThreadTime) thread[side].push(threadTime() - before);
    if (side === "on") await settled();
  }
  const at = (values: number[], share: number) => [...values].sort((a, b) => a - b)[Math.floor(values.length * share)].toFixed(2);
  const changes = times.off.map((off, index) => (times.on[index] / off - 1) * 100), total = (values: number[]) => values.reduce((sum, value) => sum + value, 0);
  console.log(`${steady ? "steady" : "burst"}: ${pairs} pairs of ${RUNS} runs. Total ${((total(times.on) / total(times.off) - 1) * 100).toFixed(1)}%, median pair ${median(changes).toFixed(1)}%.`);
  for (const side of ["off", "on"] as const) console.log(`${side.padEnd(3)} one request: ${at(latency[side], 0.5)} ms typical, ${at(latency[side], 0.9)} at 90%, ${at(latency[side], 0.99)} at 99%`);
  if (hasThreadTime) console.log(`processor time of the daemon's thread for each block: off ${(total(thread.off) / pairs).toFixed(0)} ms, on ${(total(thread.on) / pairs).toFixed(0)} ms`);
  console.log(`off ${times.off.map(value => value.toFixed(0)).join(" ")} ms\non  ${times.on.map(value => value.toFixed(0)).join(" ")} ms`);
} finally { daemon.kill(); await daemon.exited; rmSync(home, { recursive: true, force: true }); }
