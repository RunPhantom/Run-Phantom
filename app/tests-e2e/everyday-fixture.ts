import { expect } from "./fixtures";

export interface SpanInput {
  id: string;
  parent?: string;
  name: string;
  kind: "agent" | "tool" | "model";
  /** Milliseconds after the run started. */
  at: number;
  ms?: number;
  error?: string;
  args?: unknown;
  result?: unknown;
  messages?: unknown;
  output?: string;
  attributes?: Record<string, string | number>;
}

const hex = (value: string) => [...new TextEncoder().encode(value)].map(byte => byte.toString(16).padStart(2, "0")).join("").slice(0, 16).padEnd(16, "0");
/** Span ids are 16 hex characters on the wire, so a fixture names its spans in at most eight letters. */
export const spanId = hex;

/** Sends one run as an OpenTelemetry GenAI exporter would. */
export async function sendRun(url: string, runId: string, startedAgoMs: number, spans: readonly SpanInput[]): Promise<void> {
  const start = Date.now() - startedAgoMs, nanos = (ms: number) => String(BigInt(Math.round(ms)) * 1_000_000n);
  const json = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value);
  const body = spans.map(span => {
    const operation = { agent: "invoke_agent", tool: "execute_tool", model: "chat" }[span.kind];
    const attributes: Record<string, string | number | undefined> = {
      "gen_ai.operation.name": operation,
      ...(span.kind === "agent" ? { "gen_ai.agent.name": span.name } : {}),
      ...(span.kind === "agent" && !span.parent ? { "ai.telemetry.metadata.runphantom.eventName": span.name } : {}),
      ...(span.kind === "tool" ? { "gen_ai.tool.name": span.name, "gen_ai.tool.call.id": `call_${span.id}`, "gen_ai.tool.call.arguments": json(span.args ?? {}), "gen_ai.tool.call.result": json(span.result ?? { ok: true }) } : {}),
      ...(span.kind === "model" ? { "gen_ai.provider.name": "openai", "gen_ai.request.model": "gpt-4o-mini", "gen_ai.response.model": "gpt-4o-mini", "gen_ai.usage.input_tokens": 100, "gen_ai.usage.output_tokens": 10 } : {}),
      ...(span.messages === undefined ? {} : { "gen_ai.input.messages": json(span.messages) }),
      ...(span.output === undefined ? {} : { "gen_ai.output.messages": json([{ role: "assistant", parts: [{ type: "text", content: span.output }] }]) }),
      ...span.attributes,
    };
    return {
      traceId: runId, spanId: hex(span.id), ...(span.parent ? { parentSpanId: hex(span.parent) } : {}), name: span.kind === "tool" ? `execute_tool ${span.name}` : span.name,
      startTimeUnixNano: nanos(start + span.at), endTimeUnixNano: nanos(start + span.at + (span.ms ?? 20)), status: span.error ? { code: 2, message: span.error } : { code: 1 },
      attributes: Object.entries(attributes).flatMap(([key, value]) => value === undefined ? [] : [{ key, value: typeof value === "number" ? { intValue: String(value) } : { stringValue: value } }]),
    };
  });
  const response = await fetch(`${url}/v1/traces`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: body }] }] }) });
  expect(response.ok, `POST /v1/traces -> ${response.status}`).toBe(true);
}

export const textMessage = (role: string, content: string) => ({ role, parts: [{ type: "text", content }] });
export const toolMessage = (id: string, response: unknown) => ({ role: "tool", parts: [{ type: "tool_call_response", id, response }] });
export const toolCallMessage = (id: string, name: string, args: unknown = {}) => ({ role: "assistant", parts: [{ type: "tool_call", id, name, arguments: args }] });
