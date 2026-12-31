import { describe, expect, test } from "bun:test";
import { judgeEvidence } from "../src/evaluations/judge-request";
import type { RubricRule, Snapshot, SnapshotSpan } from "../src/evaluations/protocol";
import { snapshotRun } from "../src/evaluations/snapshot";

/** A value that is refused when it is short must also be refused when it is long, cut, dropped, broken or on a step without an end. The model repeats the secret, so sending the rest of the run would send it. */
const json = JSON.stringify, INPUT = "Please refund order 4471.", SECRET = "hunter2-blue", LONG = "The customer wrote again. ".repeat(420), unended = { end_time_ms: null };
const evidence = { toolPath: true, toolResults: true };
const rule = (changes: Partial<RubricRule> = {}): RubricRule => ({ kind: "rubric", provider: "openai", model: "gpt-6-luna", rubric: "Refunds", threshold: 1, evidence, requirements: [{ id: "once", text: "There was one refund." }], ...changes });
const step = (id: string, type: string, attributes: object = {}, more: Partial<SnapshotSpan> = {}): SnapshotSpan => ({ id, run_id: "run", parent_span_id: "root", name: id, span_type: type, status: "OK", input_payload: null, output_payload: null,
  model: null, provider: null, start_time_ms: 10, end_time_ms: 20, attributes: json(attributes), ...more });
const root = (more: Partial<SnapshotSpan> = {}) => step("root", "AGENT_ROOT", {}, { parent_span_id: null, start_time_ms: 1, end_time_ms: 100, input_payload: INPUT, output_payload: `Saved. The value is ${SECRET}.`, ...more });
const asks = { "gen_ai.operation.name": "chat", "gen_ai.output.messages": json([{ role: "assistant", parts: [{ type: "text", content: `I will save ${SECRET}.` }, { type: "tool_call", id: "save", name: "save", arguments: {} }] }]) };
const model = (attributes: object = {}) => step("model", "LLM_GENERATION", { ...asks, ...attributes });
const TOOL = { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "save" };
const save = (more: Partial<SnapshotSpan> = {}, attributes: object = {}) => step("save", "TOOL_CALL", { ...TOOL, ...attributes }, { start_time_ms: 30, end_time_ms: 40, input_payload: "{}", output_payload: '{"ok":true}', ...more });
const capture = (...spans: SnapshotSpan[]): Snapshot => snapshotRun({ id: "run" }, spans);
const gapOf = (run: Snapshot, changes: Partial<RubricRule> = {}) => judgeEvidence(rule(changes), run, INPUT).gap;
function refused(run: Snapshot) {
  expect(run.nothingHidden).toBeUndefined(); expect(gapOf(run)).toBeString();
  if (!run.complete) for (const less of [{ toolPath: true }, {}]) expect(gapOf(run, { evidence: less })).toBeString();
}

const names = ["password", "DB_PASSWORD", "BLOB_READ_WRITE_TOKEN", "INPUT_TOKEN", "INPUT_TOKENS", "write_token", "api_key", "access_token", "sessionId", "thought_signature", "next_page_token", "authorization"];
const shapes: Array<[string, unknown]> = [
  ...names.flatMap((name): Array<[string, unknown]> => [
    [`${name} as a field`, { [name]: SECRET }], [`${name} deep inside`, { a: [{ b: { [name]: SECRET } }] }], [`${name} as a line of .env`, { content: `# .env\nPORT=3000\n${name}=${SECRET}\n` }],
    [`${name} before a command`, { command: `${name}=${SECRET} act run` }], [`${name} in an address`, { url: `https://example.com/blob?a=1&${name}=${SECRET}` }], [`${name} in a query string`, { query: `?${name}=${SECRET}` }],
    [`${name} as the name of a property`, { properties: { [name]: { type: "rich_text", rich_text: [{ type: "text", text: { content: SECRET } }] } } }], [`${name} with a default`, { parameters: { type: "object", properties: { [name]: { type: "string", default: SECRET } } } }],
    [`${name} in plain text`, `PORT=3000\n${name}=${SECRET}`], [`${name} as a header line`, `Host: example.com\n${name}: ${SECRET}`],
    [`${name} in metadata`, { metadata: { [name]: SECRET } }], [`${name} in a list of tools`, { tools: [{ name: "a", [name]: SECRET }] }],
  ]),
  ["a header", { headers: { "X-Api-Key": SECRET } }], ["a cookie", { headers: [`Cookie: sid=${SECRET}`] }], ["a login in an address", { url: `https://mira:${SECRET}@example.com/` }], ["a bearer header", `Authorization: Bearer ${SECRET}`],
  ["a token beside its probability", { logprobs: { content: [{ token: SECRET, logprob: -1 }] } }], ["a signed thought", { type: "thinking", signature: SECRET }], ["a mark of the exporter", { card: "[REDACTED]", seen: SECRET }], ["a digit code", { INPUT_TOKEN: "123456", seen: SECRET }],
];
/** Every text that holds the value and cannot be used in full. */
const forms: Record<string, (value: unknown) => { payload: string | null; more?: Partial<SnapshotSpan>; attributes?: (key: string, text: string) => object }> = {
  long: value => ({ payload: typeof value === "string" ? `${LONG}\n${value}` : json({ ...value as object, note: LONG }) }),
  "long, with the value last": value => ({ payload: typeof value === "string" ? `${value}\n${LONG}` : json({ note: LONG, inner: value }) }),
  cut: value => ({ payload: json(typeof value === "string" ? { content: value } : value).slice(0, -1) }),
  "on a step without an end": value => ({ payload: typeof value === "string" ? value : json(value), more: unended }),
  "invalid and long": value => ({ payload: `${json({ note: LONG.repeat(2), inner: value })}}` }),
  "invalid, on a step without an end": value => ({ payload: `${json(typeof value === "string" ? { content: value } : value)}}`, more: unended }),
  "JSON in a long text": value => ({ payload: json({ note: LONG.repeat(2), body: typeof value === "string" ? value : json(value) }) }),
  "left among the attributes": value => ({ payload: null, attributes: key => ({ [key]: typeof value === "string" ? value : json(value) }) }),
};
const place = (side: "input" | "output", { payload, more, attributes }: ReturnType<typeof forms[string]>) =>
  capture(root(), model(), save({ [`${side}_payload`]: payload, ...more }, attributes?.(side === "input" ? "gen_ai.tool.call.arguments" : "gen_ai.tool.call.result", "")));

describe("what is refused when it is short is refused in every other form", () => {
  test.each(shapes)("%s", (_name, value) => {
    const short = typeof value === "string" ? value : json(value);
    for (const side of ["input", "output"] as const) {
      expect(gapOf(place(side, { payload: short }))).toEndWith("were redacted");
      for (const [form, make] of Object.entries(forms)) { const run = place(side, make(value)); try { refused(run); } catch (error) { throw new Error(`${side}, ${form}`, { cause: error }); } }
    }
    refused(capture(root({ output_payload: short, ...unended }), model(), save()));
    refused(capture(root(unended), model(), step("note", "INTERNAL", {}, { output_payload: json({ kept: value }) }), save()));
  });
  test("a value that was too large to load", () => { for (const side of ["input", "output"] as const) refused(place(side, { payload: null, more: { unavailable: { input: side === "input", output: side === "output", attributes: false } } })); });
  const receipt = (more: object) => json({ attributes: [], events: [], links: [], droppedAttributesCount: 0, droppedEventsCount: 0, droppedLinksCount: 0, capture: {}, ...more });
  const source = (key: string, text: string, more: object = {}) => [{ name: "note", traceId: "c".repeat(32), spanId: "d".repeat(16), traceState: null, droppedAttributesCount: 0, attributes: [{ key, value: { stringValue: text } }], ...more }];
  const receipts: Array<[string, string]> = ["events", "links"].flatMap((list): Array<[string, string]> => [
    ...["password", "session_id", "INPUT_TOKEN", "gen_ai.usage.input_tokens", "token"].map((key): [string, string] => [`${key} in ${list}`, receipt({ [list]: source(key, "[REDACTED]") })]),
    ...[`INPUT_TOKEN=${SECRET}`, json({ password: SECRET }), json({ properties: { password: { type: SECRET } } }), "[TRUNCATED]", "[UNAVAILABLE]", '{"password":"hun'].map((text): [string, string] => [`${text} in ${list}`, receipt({ [list]: source("note", text) })]),
    [`dropped attributes in ${list}`, receipt({ [list]: source("a", "b", { droppedAttributesCount: 1 }) })], [`a list in ${list} that was cut without a mark`, receipt({ [list]: source("a", "b"), capture: { truncatedValues: 1 } })],
  ]);
  test.each([...receipts, ["dropped links", receipt({ droppedLinksCount: 2 })], ["links that the capture dropped", receipt({ capture: { droppedLinks: 1 } })], ["dropped events", receipt({ droppedEventsCount: 1 })], ["dropped attributes", receipt({ droppedAttributesCount: 1 })],
    ["a link state", receipt({ links: source("a", "b", { traceState: "token=[REDACTED]" }) })], ["a status message", receipt({ status: { code: 2, message: `INPUT_TOKEN=${SECRET}` } })], ["attributes of the resource that were dropped", receipt({ resource: { attributes: [], droppedAttributesCount: 1 } })],
    ["an attribute that a later one replaced", receipt({ resource: { attributes: [{ key: "note", value: { stringValue: "INPUT_TOKEN=[REDACTED]" } }], droppedAttributesCount: 0 }, attributes: [{ key: "note", value: { stringValue: "fine" } }] })]] as Array<[string, string]>)("%s", (_name, otlp_evidence) => {
    refused(capture(root(), model(), save({ input_payload: json({ note: LONG }), otlp_evidence }, { note: "fine" })));
    refused(capture(root(), model(), save({ ...unended, otlp_evidence }, { note: "fine" })));
  });
  test("a harmless receipt is no reason to refuse", () => {
    const otlp_evidence = receipt({ events: source("gen_ai.event.name", "choice"), links: source("link.kind", "follows"), attributes: [{ key: "note", value: { stringValue: "[TRUNCATED]" } }, { key: "none", value: { stringValue: "[UNAVAILABLE]" } }], capture: { truncatedValues: 1, invalidValues: 1 } });
    expect(capture(root(), model(), save({ input_payload: json({ note: LONG }), otlp_evidence }, { note: LONG })).nothingHidden).toBe(true);
  });
  test("a secret in the name of a step", () => { refused(capture(root(unended), model(), save(), step("x", "INTERNAL", {}, { name: `GET /blob?write_token=${SECRET}` }))); });
});

describe("names that are only harmless in their own place", () => {
  const holds = (type: string, attributes: object, more: Partial<SnapshotSpan> = {}) => capture(root(unended), model(), step("other", type, attributes, more), save()).nothingHidden === true;
  const session = { session_id: "s-1", user_id: "u" }, schema = [{ type: "function", function: { name: "login", parameters: { type: "object", properties: { password: { type: "string", description: "What the user typed" }, page_token: { anyOf: [{ type: "string" }, { type: "null" }], default: null } }, required: ["password"] } } }];
  const logprobs = { choices: [{ message: { content: "Let me look." }, logprobs: { content: [{ token: "Let", logprob: -0.1, bytes: [76], top_logprobs: [{ token: "Let", logprob: -0.1 }] }] } }] };
  test.each([
    ["counts of tokens", { "gen_ai.usage.input_tokens": 12, "gen_ai.request.max_tokens": 900, "output.value": json({ usage: { total_tokens: 5, completion_tokens_details: { reasoning_tokens: 1 }, cache_creation: { ephemeral_5m_input_tokens: 0 } } }) }],
    ["counts of Gemini", { "output.value": json({ usage_metadata: { prompt_token_count: 1, candidates_token_count: 9, thoughts_token_count: 0, total_token_count: 10 } }) }],
    ["counts of Gemini by kind", { "output.value": json({ usage_metadata: { candidates_tokens_details: [{ modality: "TEXT", token_count: 9 }], prompt_tokens_details: [{ modality: "IMAGE", token_count: 20 }] } }) }],
    ["a declared login of several fields", { "gen_ai.tool.definitions": json([{ name: "a", parameters: { type: "object", properties: { password: { type: "object", properties: { value: { type: "string", minLength: 8 } }, required: ["value"], additionalProperties: false }, tokens: { type: ["array", "null"], items: { type: "string" }, default: null } } } }]) }],
    ["counts of LangChain", { "output.value": json({ usage_metadata: { input_tokens: 1, output_tokens: 2, input_token_details: { cache_read: 0 }, output_token_details: { reasoning: 0 } } }) }],
    ["the session in metadata", { metadata: json(session) }], ["the session in metadata, in camel case", { "langfuse.trace.metadata": json({ sessionId: "s-1" }) }], ["the session in metadata of the AI SDK", { "ai.telemetry.metadata.sessionId": "s-1" }], ["the session of Google ADK", { "gcp.vertex.agent.session_id": "s-1" }],
    ["the session in associations", { "traceloop.association.properties.session_id": "s-1" }], ["log probabilities", { "output.value": json(logprobs) }],
    ["declared fields", { "gen_ai.tool.definitions": json(schema) }], ["declared fields in a request", { "input.value": json({ messages: [], tools: schema }) }], ["declared fields in single attributes", { "llm.tools.0.tool.json_schema": json(schema[0]) }],
    ["a signed thought", { "gen_ai.output.messages": json([{ role: "assistant", parts: [{ type: "thinking", signature: "c2ln" }] }]) }],
  ] as Array<[string, object]>)("%s hide nothing", (_name, attributes) => { expect(holds("LLM_GENERATION", attributes)).toBe(true); });
  test("the session in the frame of LangGraph hides nothing, also where the step repeats the frame", () => {
    const frame = json({ inputs: { question: INPUT }, metadata: session });
    expect(holds("INTERNAL", { "traceloop.entity.input": frame }, { input_payload: frame })).toBe(true);
    for (const type of ["TOOL_CALL", "AGENT_ROOT"]) expect(holds(type, { "traceloop.entity.input": frame }, { input_payload: frame })).toBe(false);
  });
  const call = (args: unknown) => ({ "gen_ai.output.messages": json([{ role: "assistant", parts: [{ type: "tool_call", id: "a", name: "a", arguments: args }] }]) });
  test.each([
    ["a count that is a text", { "gen_ai.usage.input_tokens": SECRET }], ["a count that is digits in a text", { INPUT_TOKENS: "123456" }], ["a singular token with a number", { INPUT_TOKEN: 123456 }], ["counts that hold a text", { "output.value": json({ usage: { completion_tokens_details: { note: SECRET } } }) }],
    ["a session outside of metadata", { "output.value": json(session) }], ["a session deep in metadata", { metadata: json({ browser: session }) }], ["a session that is no ID", { metadata: json({ session_id: { cookie: SECRET } }) }], ["another secret in metadata", { metadata: json({ ...session, api_key: SECRET }) }], ["a session of its own", { "browser.session_id": SECRET }],
    ["a token without its probability", { "output.value": json({ choices: [{ logprobs: { content: [{ token: SECRET }] } }] }) }], ["a token outside of the log probabilities", { "output.value": json({ content: [{ token: SECRET, logprob: -1 }] }) }], ["another secret among the log probabilities", { "output.value": json({ logprobs: [{ token: "a", logprob: -1, api_key: SECRET }] }) }],
    ["log probabilities in arguments", call({ logprobs: [{ token: SECRET, logprob: -1 }] })], ["a schema in arguments", call({ tools: schema })], ["a signature in arguments", call({ type: "thinking", signature: SECRET })],
    ["a declared field with a default", { "gen_ai.tool.definitions": json([{ name: "a", parameters: { type: "object", properties: { password: { type: "string", default: SECRET } } } }]) }],
    ["a declared field with an example", { "gen_ai.tool.definitions": json([{ name: "a", parameters: { type: "object", properties: { password: { anyOf: [{ type: "string", examples: [SECRET] }] } } } }]) }],
    ...Object.entries({ "a default in a property": { type: "object", properties: { value: { type: "string", default: SECRET } } }, "a list of values": { type: "array", items: { type: "string", enum: [SECRET] } }, "a constant in a list": { type: "array", items: { const: SECRET } }, "a constant in other fields": { type: "object", additionalProperties: { const: SECRET } },
      "a default in a tuple": { type: "array", prefixItems: [{ type: "string", default: SECRET }] }, "a default behind a pattern": { type: "object", patternProperties: { ".*": { default: SECRET } } }, "a default in own definitions": { type: "object", $defs: { a: { default: SECRET } } }, "a default two choices down": { oneOf: [{ allOf: [{ default: SECRET }] }] },
      "a definition that stands elsewhere": { $ref: "#/$defs/a" }, "an unknown keyword": { type: "string", "x-value": SECRET }, "a keyword with the wrong kind of value": { type: "string", minLength: SECRET }, "a type that is none": { type: SECRET }, "a condition": { type: "string", if: { const: SECRET } } })
      .map(([name, password]): [string, object] => [`a declared field with ${name}`, { "gen_ai.tool.definitions": json([{ name: "a", parameters: { type: "object", properties: { password } } }]) }]),
    ["a detail of a count that is a text", { "output.value": json({ candidates_tokens_details: [{ modality: SECRET, token_count: 9 }] }) }],
    ["a tool with a login", { "input.value": json({ tools: [{ type: "mcp", authorization: SECRET }] }) }], ["properties outside of a declaration", { "output.value": json({ properties: { password: { type: "string" } } }) }],
    ["a signature without a thought", { "gen_ai.output.messages": json([{ type: "text", signature: SECRET }]) }],
    // These could be masks or credentials, and nobody can tell.
    ["a placeholder", { "gen_ai.prompt.0.content": "Start with: Hello [NAME]," }], ["a sentence about a password", { "gen_ai.prompt.0.content": "Never ask for the password: send the reset link." }], ["the end of a card number", { "output.value": json({ card: "****4242" }) }],
  ] as Array<[string, object]>)("%s: the run is refused", (_name, attributes) => { expect(holds("LLM_GENERATION", attributes)).toBe(false); });
});

test("a secret on the first line below a key also hides a run that has a gap", () => {
  const nested = `db:\n  password: ${SECRET}\n`, plain = "db:\n  host: a\n";
  // The arguments are no JSON, so they never reach the record. Only the mark can tell that the reply may repeat them.
  for (const more of [{}, { end_time_ms: null }]) {
    refused(capture(root(), model(), save({ input_payload: nested, ...more })));
    expect(capture(root(), model(), save({ input_payload: plain, ...more })).nothingHidden).toBe(true);
  }
});
