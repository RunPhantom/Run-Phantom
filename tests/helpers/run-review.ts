import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, getDrizzleDb } from "../../src/db";
import { loadReviewEvidence } from "../../src/evaluations/run-review/evidence";
import { reviewFacts } from "../../src/evaluations/run-review/facts";
import type { FactReview } from "../../src/evaluations/run-review/types";

const START = 1_795_000_000_000;
/** Long after the last step, so a run without an end counts as stopped and not as still working. */
export const LATER = START + 3_600_000;

export function temporaryWorkspace(): () => void {
  const directory = mkdtempSync(path.join(tmpdir(), "rp-run-review-")), previous = process.env.RUNPHANTOM_DB_PATH;
  closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "workspace.db");
  return () => { closeDb(); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous; rmSync(directory, { recursive: true, force: true }); };
}

export interface Step { tool: string; args?: unknown; result?: unknown; error?: string; /** Leaves the step out of the trace, as many SDKs do. The answer is still in the next model call. */ unrecorded?: true; /** No answer anywhere. */ unanswered?: true; /** Neighbours with the same number were requested by one model call. */ group?: number }
export interface Scene {
  id?: string; user?: string; system?: string; steps?: Step[]; reply?: string | null; finish?: string;
  tools?: Array<string | { name: string; description: string }>; history?: unknown[]; ended?: boolean; root?: boolean; failed?: string;
  /** Extra user messages, placed before the step with this index. */
  says?: Record<number, string>;
}
interface Span { id: string; parent: string | null; name: string; type: string; status?: string; input?: string | null; output?: string | null; attributes?: Record<string, unknown>; start: number; end: number | null }

export function insertRun(id: string, spans: readonly Span[], updatedAt = START): void {
  const db = getDrizzleDb().$client;
  db.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,?,?,?)").run(id, "Stock assistant", START, updatedAt);
  for (const span of spans) db.query("INSERT INTO spans(id,run_id,parent_span_id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,attributes) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .run(span.id, id, span.parent, span.name, span.type, span.status ?? "OK", span.input ?? null, span.output ?? null, span.start, span.end, JSON.stringify(span.attributes ?? {}));
}

/** One model call before each tool step and one for the reply, in the form that OpenTelemetry describes. */
export function captureScene({ id = "run", user = "How many packs of agarose are left?", system, steps = [], reply = "There are 12 packs left.", finish = "stop", tools, history = [], ended = true, root = true, failed, says = {} }: Scene): void {
  const parent = root ? "root" : null, spans: Span[] = [], input: unknown[] = [...history, { role: "user", parts: [{ type: "text", content: user }] }];
  let at = START + 10;
  const model = (name: string, parts: unknown[], reason: string) => {
    spans.push({ id: name, parent, name: "chat", type: "LLM_GENERATION", start: at, end: at + 5, attributes: {
      "gen_ai.operation.name": "chat", "gen_ai.input.messages": JSON.stringify(input), "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts, finish_reason: reason }]), "gen_ai.response.finish_reasons": JSON.stringify([reason]),
      ...(system ? { "gen_ai.system_instructions": JSON.stringify([{ type: "text", content: system }]) } : {}), ...(tools ? { "gen_ai.tool.definitions": JSON.stringify(tools.map(tool => ({ type: "function", ...(typeof tool === "string" ? { name: tool } : tool) }))) } : {}) } });
    at += 10; input.push({ role: "assistant", parts });
  };
  for (let from = 0, to = 0; from < steps.length; from = to) {
    do to++; while (to < steps.length && steps[from].group !== undefined && steps[to].group === steps[from].group);
    const together = steps.slice(from, to).map((step, offset) => ({ step, index: from + offset, call: `call-${from + offset}`, result: step.result ?? (step.error ? { error: step.error } : { ok: true }) }));
    if (says[from]) input.push({ role: "user", parts: [{ type: "text", content: says[from] }] });
    model(`ask-${from}`, together.map(({ step, call }) => ({ type: "tool_call", id: call, name: step.tool, arguments: step.args ?? {} })), "tool_calls");
    for (const { step, index, call, result } of together) {
      if (!step.unrecorded && !step.unanswered) spans.push({ id: `tool-${index}`, parent, name: `execute_tool ${step.tool}`, type: "TOOL_CALL", status: step.error ? "ERROR" : "OK", start: at, end: at + 5,
        attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": step.tool, "gen_ai.tool.call.id": call, "gen_ai.tool.call.arguments": JSON.stringify(step.args ?? {}), "gen_ai.tool.call.result": typeof result === "string" ? result : JSON.stringify(result), ...(step.error ? { "otel.status.message": step.error } : {}) } });
      at += 10;
      if (!step.unanswered) input.push({ role: "tool", parts: [{ type: "tool_call_response", id: call, response: typeof result === "string" ? result : JSON.stringify(result) }] });
    }
  }
  if (reply !== null) model("reply", reply ? [{ type: "text", content: reply }] : [], finish);
  if (root && ended) spans.unshift({ id: "root", parent: null, name: "agent", type: "AGENT_ROOT", status: failed ? "ERROR" : "OK", start: START, end: at, input: user, output: failed ? null : reply, attributes: failed ? { "otel.status.message": failed } : {} });
  insertRun(id, spans);
}

export function review(scene: Scene): FactReview {
  captureScene(scene);
  return reviewFacts(loadReviewEvidence(scene.id ?? "run", LATER));
}
export const problems = (result: FactReview) => result.findings.filter(finding => finding.level === "problem").map(finding => finding.title);
export const notes = (result: FactReview) => result.findings.filter(finding => finding.level === "note").map(finding => finding.title);
export const area = (result: FactReview, name: FactReview["areas"][number]["area"]) => result.areas.find(item => item.area === name)!;
