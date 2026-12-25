import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb } from "../src/db";
import { parseOtlpRequest } from "../src/parse";
import { createServer } from "../src/server";

const attr = (values: Record<string, string>) => Object.entries(values).map(([key, stringValue]) => ({ key, value: { stringValue } }));
const TRACE = "0af7651916cd43dd8448eb211c80319c", ROOT = "b7ad6b7169203331", CHILD = "00f067aa0ba902b7";
const START = BigInt(Date.now() - 60_000) * 1_000_000n;
interface Shape { spanId?: string; parentSpanId?: string; name?: string; attributes?: Record<string, string>; events?: { name: string; attributes: Record<string, string> }[]; status?: { code?: number; message?: string } }
const span = (shape: Shape) => ({
  traceId: TRACE, spanId: shape.spanId ?? ROOT, ...(shape.parentSpanId === undefined ? {} : { parentSpanId: shape.parentSpanId }), name: shape.name ?? "step",
  startTimeUnixNano: String(START), endTimeUnixNano: String(START + 2_000_000_000n), attributes: attr(shape.attributes ?? {}),
  events: (shape.events ?? []).map(event => ({ name: event.name, timeUnixNano: String(START), attributes: attr(event.attributes) })), status: shape.status ?? {},
});
const batch = (...spans: Shape[]) => ({ resourceSpans: [{ scopeSpans: [{ spans: spans.map(span) }] }] });
const one = (shape: Shape) => parseOtlpRequest(batch(shape))[0];

describe("a root span is a root in every spelling exporters use", () => {
  for (const [label, parentSpanId] of [["left out", undefined], ["an empty string", ""], ["all zeros", "0000000000000000"], ["all zeros in base64", "AAAAAAAAAAA="]] as const) {
    test(`parent ${label}`, () => expect(one({ parentSpanId }).parentSpanId).toBeUndefined());
  }
  test("a real parent is kept", () => expect(one({ spanId: CHILD, parentSpanId: ROOT }).parentSpanId).toBe(ROOT));
});

describe("only a failure gives a step an error message", () => {
  test("a model reply in a span event is not an error", () => {
    const parsed = one({ attributes: { "gen_ai.operation.name": "chat" }, events: [{ name: "gen_ai.choice", attributes: { message: "On its way" } }] });
    expect(parsed.status).toBe("OK");
    expect(parsed.attributes["otel.status.message"]).toBeUndefined();
  });
  test("a log event does not turn a successful tool call into a failed one", () => {
    const parsed = one({ attributes: { "ai.toolCall.name": "lookup", "ai.toolCall.result": "{\"found\":true}" }, events: [{ name: "log", attributes: { message: "cache miss" } }] });
    expect(parsed.normalized).toMatchObject({ kind: "tool", resultIsError: false });
  });
  test("an exception the step recovered from does not fail it", () => {
    const parsed = one({ attributes: { "ai.toolCall.name": "lookup", "ai.toolCall.result": "{\"found\":true}" }, status: { code: 1 }, events: [{ name: "exception", attributes: { "exception.message": "timed out once" } }] });
    expect(parsed.normalized).toMatchObject({ kind: "tool", resultIsError: false });
  });
  test("a failed step takes the exception before any other event", () => {
    const parsed = one({ status: { code: 2 }, events: [{ name: "gen_ai.choice", attributes: { message: "Partial answer" } }, { name: "log", attributes: { message: "retrying" } }, { name: "exception", attributes: { "exception.type": "ValueError", "exception.message": "bad id" } }] });
    expect(parsed.attributes["otel.status.message"]).toBe("bad id");
  });
  test("a failed step never takes a model reply as its reason", () => {
    expect(one({ status: { code: 2 }, events: [{ name: "gen_ai.choice", attributes: { message: "Partial answer" } }] }).attributes["otel.status.message"]).toBeUndefined();
  });
  test("a failed step still reads the message of a plain event", () => {
    expect(one({ status: { code: 2 }, events: [{ name: "error", attributes: { message: "disk full" } }] }).attributes["otel.status.message"]).toBe("disk full");
  });
  test("an exception type alone does not fail a step that reported no error", () => {
    const parsed = one({ attributes: { "ai.toolCall.name": "lookup", "ai.toolCall.result": "ok" }, events: [{ name: "exception", attributes: { "exception.type": "Retry" } }] });
    expect(parsed.normalized).toMatchObject({ kind: "tool", resultIsError: false });
  });
  test("an exception without a message leaves its type", () => {
    expect(one({ status: { code: 2 }, events: [{ name: "exception", attributes: { "exception.type": "TimeoutError" } }] }).attributes["otel.status.message"]).toBe("TimeoutError");
  });
});

describe("a step that was sent without its end is open", () => {
  const sent = (end: Record<string, unknown>, shape: Shape = {}) => {
    const { endTimeUnixNano: _, ...open } = span(shape);
    return parseOtlpRequest({ resourceSpans: [{ scopeSpans: [{ spans: [{ ...open, ...end }] }] }] })[0];
  };
  for (const [label, end] of [["left out", {}], ["0", { endTimeUnixNano: "0" }], ["empty", { endTimeUnixNano: "" }]] as const) {
    test(`end ${label}`, () => expect(sent(end)).toMatchObject({ status: "UNSET", durationMs: null, startTimeMs: Number(START / 1_000_000n), endTimeMs: 0 }));
  }
  test("neither time is given", () => expect(sent({ startTimeUnixNano: undefined })).toMatchObject({ status: "UNSET", durationMs: null, endTimeMs: 0 }));
  test("a stated error is still an error", () => expect(sent({}, { status: { code: 2 } }).status).toBe("ERROR"));
});

describe("the daemon reports the outcome of such a run", () => {
  const saved = { db: process.env.RUNPHANTOM_DB_PATH, secrets: process.env.RUNPHANTOM_SECRET_STORE_PATH };
  let directory: string, url: string, close: () => Promise<void>;
  beforeEach(async () => {
    closeDb();
    directory = mkdtempSync(path.join(tmpdir(), "rp-outcome-"));
    process.env.RUNPHANTOM_DB_PATH = path.join(directory, "runs.db");
    process.env.RUNPHANTOM_SECRET_STORE_PATH = path.join(directory, "secrets.json");
    const daemon = await createServer(0);
    await new Promise<void>(resolve => daemon.server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(daemon.server.address() as AddressInfo).port}`;
    close = async () => { await daemon.close(); };
  });
  afterEach(async () => {
    await close();
    closeDb();
    for (const [key, value] of [["RUNPHANTOM_DB_PATH", saved.db], ["RUNPHANTOM_SECRET_STORE_PATH", saved.secrets]] as const) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(directory, { recursive: true, force: true });
  });

  test("a run whose agent has no recorded end is not complete until the end arrives", async () => {
    const root = { parentSpanId: "", name: "invoke_agent", attributes: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "support" } };
    const { endTimeUnixNano: _, ...open } = span(root);
    const send = async (spans: unknown[]) => {
      expect((await fetch(`${url}/v1/traces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] }) })).status).toBe(200);
      return (await (await fetch(`${url}/api/runs`)).json() as Record<string, unknown>[])[0];
    };
    const early = await send([open, span({ spanId: CHILD, parentSpanId: ROOT, name: "chat", attributes: { "gen_ai.operation.name": "chat" } })]);
    expect(early).toMatchObject({ finished: 0 });
    expect(["live", "quiet", "interrupted"]).toContain(early.run_status as string);
    expect(await send([span(root)])).toMatchObject({ finished: 1, run_status: "complete", duration_ms: 2000 });
  });
  test("it finishes, names its agent and states an error type as the reason", async () => {
    const body = batch({ parentSpanId: "", name: "invoke_agent", attributes: { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "support" }, status: { code: 2 } },
      { spanId: CHILD, parentSpanId: ROOT, name: "chat", attributes: { "gen_ai.operation.name": "chat", "error.type": "RateLimitError" }, status: { code: 2 } });
    expect((await fetch(`${url}/v1/traces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status).toBe(200);
    const [run] = await (await fetch(`${url}/api/runs`)).json() as Record<string, unknown>[];
    expect(run).toMatchObject({ agent: "support", run_status: "failed", finished: 1, duration_ms: 2000 });
    const outline = await (await fetch(`${url}/api/runs/${TRACE}/outline`)).json() as { errors: { span_id: string; reason: string }[] };
    expect(outline.errors.find(error => error.span_id === CHILD)?.reason).toBe("RateLimitError");
    const found = await (await fetch(`${url}/api/runs/search?q=RateLimitError`)).json() as { items?: { id: string }[]; runs?: { id: string }[] };
    expect((found.items ?? found.runs ?? []).map(item => item.id)).toEqual([TRACE]);
    const overview = JSON.stringify(await (await fetch(`${url}/api/overview`)).json());
    expect(overview).toContain("RateLimitError");
  });
});
