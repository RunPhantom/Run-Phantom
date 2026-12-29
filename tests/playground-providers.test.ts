import { describe, expect, test } from "bun:test";
import { readSse, ResponseLimitError } from "../src/playground/sse";
import { buildProviderRequest, classifyHttpError, playgroundError, sanitizeProviderMessage } from "../src/playground/providers";
import { parsePlaygroundRunRequest } from "../src/playground/protocol";

function body(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } });
}

async function collect(stream: ReadableStream<Uint8Array>, max = 1024 * 1024) {
  const out: Array<{ event: string | null; data: string }> = [];
  for await (const event of readSse(stream, max)) out.push(event);
  return out;
}

describe("event-stream parser", () => {
  test("handles CRLF split across chunks, comments, multi-line data and a final event without a blank line", async () => {
    expect(await collect(body(["event: a\r", "\ndata: 1\r\n\r\n: keep-alive\n\ndata: x\ndata: y\n\n", "data:no-space"]))).toEqual([
      { event: "a", data: "1" }, { event: null, data: "x\ny" }, { event: null, data: "no-space" },
    ]);
  });

  test("refuses to buffer an unbounded response", async () => {
    const failure = await collect(body(["data: " + "x".repeat(100) + "\n\n"]), 50).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(ResponseLimitError);
  });
});

describe("provider error classification", () => {
  test("drops the provider's text for auth errors so a masked key fragment never reaches the UI", () => {
    const target = { provider: "openai", model: "gpt-5.4-nano" } as const;
    const masked = "Incorrect API key provided: zzBOGUSK********************XYZW.";
    expect(playgroundError("auth", target, { providerMessage: masked, httpStatus: 401 })).toMatchObject({ kind: "auth", providerMessage: null, httpStatus: 401 });
    expect(playgroundError("quota", target, { providerMessage: "You exceeded your current quota.", httpStatus: 429 }).providerMessage).toBe("You exceeded your current quota.");
  });

  test("separates auth, quota, rate limit, model, overload and request errors", () => {
    expect(classifyHttpError("openai", 401, "{}").kind).toBe("auth");
    expect(classifyHttpError("gemini", 403, JSON.stringify({ error: { status: "PERMISSION_DENIED", message: "denied" } })).kind).toBe("auth");
    expect(classifyHttpError("openai", 429, JSON.stringify({ error: { code: "insufficient_quota", message: "quota" } })).kind).toBe("quota");
    expect(classifyHttpError("openai", 429, JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Rate limit reached" } })).kind).toBe("rate_limit");
    expect(classifyHttpError("openai", 400, JSON.stringify({ error: { message: "The model `gpt-x` does not exist" } })).kind).toBe("invalid_model");
    expect(classifyHttpError("anthropic", 503, "upstream unavailable")).toEqual({ kind: "overloaded", providerMessage: "upstream unavailable" });
    expect(classifyHttpError("anthropic", 500, "").kind).toBe("provider_error");
    expect(classifyHttpError("gemini", 400, JSON.stringify({ error: { status: "INVALID_ARGUMENT", message: "Invalid JSON payload" } })).kind).toBe("invalid_request");
    expect(classifyHttpError("gemini", 504, "").kind).toBe("timeout");
  });

  test("never keeps a key, key-shaped text or control characters in a provider message", () => {
    expect(sanitizeProviderMessage("bad key my-custom-secret\u0007 and sk-proj-abcdefghijklmnop and AIzaSyA1234567890123456789012", "my-custom-secret"))
      .toBe("bad key [REDACTED]  and [REDACTED] and [REDACTED]");
    expect(sanitizeProviderMessage("x".repeat(1000), null)!.length).toBe(600);
  });
});

test("a Claude model that takes no temperature is sent none", () => {
  const sent = (model: string) => {
    const request = parsePlaygroundRunRequest({ provider: "anthropic", model, messages: [{ role: "user", content: "hi" }], params: { temperature: 0.4 } });
    return buildProviderRequest(request, request.targets[0]!, "synthetic-key");
  };
  for (const model of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
    expect(sent(model).body).not.toHaveProperty("temperature");
    expect(sent(model).warnings).toEqual([`${model} does not accept a temperature setting, so it was sent without one.`]);
  }
  expect(sent("claude-haiku-4-5-20251001").body).toMatchObject({ temperature: 0.4 });
});

describe("OpenAI reasoning effort", () => {
  const build = (model: string, params: Record<string, unknown>, tools: unknown[] = []) => {
    const request = parsePlaygroundRunRequest({ provider: "openai", model, messages: [{ role: "user", content: "hi" }], params, tools });
    const { body, sent, warnings } = buildProviderRequest(request, request.targets[0]!, "synthetic-key");
    const { temperature, reasoning_effort } = body as Record<string, unknown>;
    return { temperature, reasoning_effort, sent, warnings };
  };
  const ping = [{ name: "ping" }];

  test("GPT-5.4 models get a temperature, with or without tools, when no effort is set", () => {
    for (const model of ["gpt-5.4-nano", "gpt-5.4-mini"]) for (const tools of [[], ping]) {
      expect(build(model, { temperature: 0.4 }, tools)).toEqual({ temperature: 0.4, reasoning_effort: undefined, sent: { temperature: 0.4, maxOutputTokens: 1024, reasoningEffort: null }, warnings: [] });
    }
  });

  test("GPT-6 Luna gets its reasoning switched off with tools, because it refuses them otherwise", () => {
    expect(build("gpt-6-luna", {}, ping)).toMatchObject({ reasoning_effort: "none", warnings: [] });
    expect(build("gpt-6-luna", { reasoningEffort: "low" })).toMatchObject({ reasoning_effort: "low", warnings: [] });
    expect(build("gpt-6-luna", {})).toMatchObject({ reasoning_effort: undefined, warnings: [] });
  });

  test("an effort is sent alone; tools win over it and it wins over a temperature", () => {
    for (const model of ["gpt-5.4-nano", "gpt-5.4-mini"]) {
      expect(build(model, { reasoningEffort: "high" })).toMatchObject({ temperature: undefined, reasoning_effort: "high", warnings: [] });
      expect(build(model, { reasoningEffort: "low", temperature: 0.4 })).toMatchObject({ temperature: undefined, reasoning_effort: "low", sent: { temperature: null, reasoningEffort: "low" },
        warnings: [`${model} does not take a temperature together with a reasoning effort, so it was sent without a temperature.`] });
      expect(build(model, { reasoningEffort: "low", temperature: 0.4 }, ping)).toMatchObject({ temperature: 0.4, reasoning_effort: undefined, sent: { temperature: 0.4, reasoningEffort: null },
        warnings: [`${model} does not take a reasoning effort together with tools, so it was sent without a reasoning effort.`] });
    }
  });
});

describe("request validation", () => {
  test("accepts the shorthand single target and fills defaults", () => {
    expect(parsePlaygroundRunRequest({ provider: "gemini", model: "gemini-2.5-flash-lite", messages: [{ role: "user", content: "hi" }] })).toEqual({
      targets: [{ provider: "gemini", model: "gemini-2.5-flash-lite" }], system: "", messages: [{ role: "user", content: "hi" }], tools: [], stream: false, source: null,
      params: { maxOutputTokens: 1024 },
    });
  });

  test("rejects a tool answer that names a different tool than the call it answers", () => {
    expect(() => parsePlaygroundRunRequest({ provider: "openai", model: "gpt-5.4-nano", messages: [
      { role: "user", content: "x" }, { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "a" }] }, { role: "tool", toolCallId: "c1", name: "b", content: "r" },
    ] })).toThrow("names tool");
  });
});
