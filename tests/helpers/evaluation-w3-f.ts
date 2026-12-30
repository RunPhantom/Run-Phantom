import { spyOn } from "bun:test";
import type { Database } from "bun:sqlite";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb } from "../../src/db";
import * as extensions from "../../src/evaluations/extensions";
import { createFExtension } from "../../src/evaluations/extensions/f";
import { createRunReviewExtension } from "../../src/evaluations/extensions/run-review";
import type { Judge } from "../../src/evaluations/judge-consent";
import { connectJudge } from "../../src/evaluations/run-review/judge-link";
import type { EvaluationExtension } from "../../src/evaluations/extensions/types";
import type { StandingCheckView, StandingTrendDetail } from "../../src/evaluations/standing-protocol";
import type { StandingCheckDraft, StandingRule } from "../../src/evaluations/protocol";
import { createServer } from "../../src/server";
import { skipDiskFlushes } from "./skip-disk-flushes";

const { createEvaluationExtensions } = extensions;
type Value = string | number | boolean;
export interface Step { id: string; parent?: string | null; name?: string; at?: number; ms?: number; error?: string | true; attributes?: Record<string, Value>; events?: unknown[] }
const attribute = ([key, value]: [string, Value]) => ({ key, value: typeof value === "string" ? { stringValue: value } : typeof value === "boolean" ? { boolValue: value } : Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value } });
const hex = (text: string, length: number) => Buffer.from(text).toString("hex").padStart(length, "0").slice(-length);
export const runId = (name: string) => hex(name, 32);
export const tool = (name: string): Record<string, Value> => ({ "ai.operationId": "ai.toolCall", "ai.toolCall.name": name });
/** Without a recorded model call, nothing proves that a tool was not called. */
export const modelCall: Step = { id: "model", parent: "root", at: 1, attributes: { "ai.operationId": "ai.generateText", "ai.response.text": "Done." } };
export const agentRoot = (agent: string, output: string | null = "Done."): Record<string, Value> =>
  ({ "runphantom.span.kind": "agent_root", "gen_ai.agent.name": agent, "runphantom.input": "Refund my order.", ...(output === null ? {} : { "runphantom.output": output }) });

/** Times are offsets from `start`, so that a test says when a run happened. */
export function trace(run: string, steps: Step[], start: number) {
  const nanos = (ms: number) => String(BigInt(Math.round(ms)) * 1_000_000n);
  return { traceId: runId(run), spans: steps.map(step => ({ traceId: runId(run), spanId: hex(step.id, 16), ...(step.parent ? { parentSpanId: hex(step.parent, 16) } : {}), name: step.name ?? step.id, kind: 1,
    startTimeUnixNano: nanos(start + (step.at ?? 0)), endTimeUnixNano: nanos(start + (step.at ?? 0) + (step.ms ?? 10)),
    status: step.error === undefined ? { code: 1 } : step.error === true ? { code: 2 } : { code: 2, message: step.error }, attributes: Object.entries(step.attributes ?? {}).map(attribute), ...(step.events ? { events: step.events } : {}) })) };
}
export const root = (agent = "support-agent", changes: Partial<Step> = {}): Step => ({ id: "root", name: "Answer", ms: 100, attributes: agentRoot(agent), ...changes });

/** What the model answered. Without it nobody can know that a tool was not asked for. */
export const model = (answer = "Done."): Step => ({ id: "model", parent: "root", name: "chat", attributes: { "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: answer }] }]) } });

/** A daemon whose live checks run on a clock the test moves. */
export class LiveDaemon {
  now = Date.now();
  base = "";
  database!: Database;
  /** Stands in for the provider that a model judge asks. */
  judge: Judge | undefined;
  /** Every check takes one millisecond, however slow the machine is. */
  #elapsed = 0;
  #arrived = new Set<string>();
  #timers = new Set<{ at: number; work: () => void }>();
  #lane: EvaluationExtension | undefined;
  #server!: Server;
  #directory = mkdtempSync(path.join(tmpdir(), "rp-live-"));
  #previous = process.env.RUNPHANTOM_DB_PATH;
  async start(): Promise<this> {
    closeDb();
    process.env.RUNPHANTOM_DB_PATH = path.join(this.#directory, "workspace.db");
    const spy = spyOn(extensions, "createEvaluationExtensions").mockImplementation(context => {
      this.database = context.database;
      skipDiskFlushes(this.database);
      return createEvaluationExtensions(context, [() => this.#lane = createFExtension(context, { now: () => this.now, elapsed: () => this.#elapsed++, after: (ms, work) => {
        const timer = { at: this.now + ms, work };
        this.#timers.add(timer);
        return () => { this.#timers.delete(timer); };
      } }, this.judge), createRunReviewExtension(connectJudge)]);
    });
    ({ server: this.#server } = await createServer(0));
    spy.mockRestore();
    this.#server.listen(0, "127.0.0.1");
    await once(this.#server, "listening");
    this.base = `http://127.0.0.1:${(this.#server.address() as { port: number }).port}`;
    await Bun.sleep(5);
    return this;
  }
  async stop(): Promise<void> {
    if (this.#server.listening) { this.#server.closeAllConnections(); await new Promise(resolve => this.#server.close(resolve)); }
    await this.#lane?.close?.();
    closeDb();
  }
  async restart(): Promise<void> { await this.stop(); await this.start(); }
  async dispose(): Promise<void> {
    await this.stop();
    if (this.#previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = this.#previous;
    rmSync(this.#directory, { recursive: true, force: true });
  }
  async call<T>(method: string, route: string, body?: unknown): Promise<{ status: number; body: T }> {
    const response = await fetch(this.base + route, { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : null) as T };
  }
  async ingest(run: string, steps: Step[], start = this.now): Promise<string> {
    const { traceId, spans } = trace(run, steps, start);
    const { status, body } = await this.call("POST", "/v1/traces", { resourceSpans: [{ scopeSpans: [{ spans }] }] });
    if (status !== 200) throw new Error(JSON.stringify(body));
    this.arrived([traceId]);
    return traceId;
  }
  /** The database notes arrivals by the real clock, which has to agree with the one the test moves. */
  arrived(ids: readonly string[]): void {
    for (const id of ids) this.database.query("UPDATE run_arrivals SET first_at=iif(?,first_at,?),last_at=? WHERE run_id=?").run(Number(this.#arrived.has(id)), this.now, this.now, id);
    for (const id of ids) this.#arrived.add(id);
  }
  /** Moves the clock and lets everything that is due by then finish. */
  pass(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const next = [...this.#timers].filter(timer => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.now = Math.max(this.now, next.at);
      this.#timers.delete(next);
      next.work();
    }
    this.now = end;
  }
  async check(rules: StandingRule[], changes: Partial<StandingCheckDraft> = {}): Promise<StandingCheckView> {
    const { status, body } = await this.call<StandingCheckView>("POST", "/api/evaluations/standing-checks", { name: "No step fails", agent: null, enabled: true, rules, ...changes });
    if (status !== 201) throw new Error(JSON.stringify(body));
    return body;
  }
  async trend(id: string, days = 7): Promise<StandingTrendDetail> { return (await this.call<StandingTrendDetail>("GET", `/api/evaluations/standing-checks/${id}/trend?days=${days}&timeZone=UTC`)).body; }
}
export const totals = ({ days, missed, waiting, notFinished }: StandingTrendDetail) => ({
  pass: days.reduce((sum, day) => sum + day.pass, 0), fail: days.reduce((sum, day) => sum + day.fail, 0), inconclusive: days.reduce((sum, day) => sum + day.inconclusive, 0), missed, waiting, notFinished });
