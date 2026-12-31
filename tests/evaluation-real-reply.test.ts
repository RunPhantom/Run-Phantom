import { describe, expect, test } from "bun:test";
import { judgeEvidence } from "../src/evaluations/judge-request";
import type { Rule, Snapshot, SnapshotSpan } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { snapshotRun } from "../src/evaluations/snapshot";
import { normalizeStoredSpan } from "../src/spans/normalize";

const INPUT = "Where is my order?", LONG = "Thanks for asking about your order. We looked at the shipping records and the warehouse log, and we issued a refund today.";
const span = (id: string, type: string, attributes: Record<string, unknown> = {}, more: Partial<SnapshotSpan> = {}): SnapshotSpan => ({
  id, run_id: "run", parent_span_id: "root", name: id, span_type: type, status: "OK", input_payload: null, output_payload: null,
  model: null, provider: null, start_time_ms: 10, end_time_ms: 20, attributes: JSON.stringify(attributes), ...more,
});
const root = (output: string | null = null) => span("root", "AGENT_ROOT", {}, { parent_span_id: null, start_time_ms: 1, end_time_ms: 100, input_payload: INPUT, output_payload: output });
const messages = (...parts: object[]) => JSON.stringify([{ role: "assistant", parts }]), says = (content: string) => ({ type: "text", content }), asks = (name = "lookup_order") => ({ type: "tool_call", id: "1", name, arguments: {} });
const chat = (output: string, more: Partial<SnapshotSpan> = {}, extra = {}) => span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.output.messages": output, ...extra }, more);
const ran = (output = "{}", name = "lookup_order") => span("ran", "TOOL_CALL", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name, "gen_ai.tool.call.id": "1" }, { start_time_ms: 21, end_time_ms: 25, output_payload: output });
const answer = (output = messages(says("It is on its way.")), extra = {}) => chat(output, { id: "answer", start_time_ms: 30, end_time_ms: 40 }, extra);
const capture = (...spans: SnapshotSpan[]): Snapshot => snapshotRun({ id: "run" }, spans);
const without: Rule = { kind: "output", operation: "notContains", value: "refund" }, contains = (value: string): Rule => ({ kind: "output", operation: "contains", value });
const REPLY: Rule[] = [without, { kind: "value", from: { in: "response" }, test: { is: "notContains", text: "refund" } }, { kind: "value", from: { in: "response" }, test: { is: "exists" } }];
const TOOLS: Rule[] = [{ kind: "tools", operation: "forbidden", names: ["issue_refund"] }, { kind: "tools", operation: "exact", names: ["lookup_order"] }];
const all = (snapshot: Snapshot, rules: Rule[]) => rules.map(rule => evaluateRule(rule, snapshot).status), open = (rules: Rule[]) => rules.map(() => "inconclusive"), pass = (rules: Rule[]) => rules.map(() => "pass");

describe("a run whose last model call asked for a tool", () => {
  const first = chat(messages(says("Let me look that up."), asks()));
  test("did not finish when nobody recorded a reply of the agent", () => {
    const sdk = span("chat", "LLM_GENERATION", { "ai.operationId": "ai.generateText.doGenerate", "ai.response.text": "Let me look that up.", "ai.response.toolCalls": '[{"toolCallId":"1","toolName":"lookup_order","input":"{}"}]', "ai.response.finishReason": "tool-calls" }, { output_payload: '{"status":"sent"}' });
    for (const captured of [capture(root(), first, ran()), capture(root(), sdk, ran()), capture(root(""), first, ran()), capture(root(), first, ran(), span("embed", "LLM_GENERATION", { "gen_ai.operation.name": "embeddings" }, { start_time_ms: 30, end_time_ms: 35 }))]) {
      expect(captured.ending).toBe("unanswered");
      expect(all(captured, [...REPLY, ...TOOLS])).toEqual(open([...REPLY, ...TOOLS]));
      expect(captured.warnings.join(" ")).toContain("The last model call asked for a tool, and no reply of the agent was recorded after it. The agent did not finish");
    }
    // A step around the agent that is none itself holds its state, and naming an output tool is not using it.
    const workflow = span("root", "TRACE", {}, { parent_span_id: null, start_time_ms: 1, end_time_ms: 100, output_payload: '{"messages":[{"type":"tool","content":"shipped"}]}' });
    for (const captured of [capture(workflow, first, ran()), capture(root(), chat(messages(says("Let me look."), asks()), {}, { "gen_ai.tool.definitions": '[{"name":"final_result"}]', "gen_ai.system_instructions": "Call final_result at the end." }), ran())]) expect([captured.ending, ...all(captured, REPLY)]).toEqual(["unanswered", ...open(REPLY)]);
    // What it did wrong stays wrong.
    expect(evaluateRule({ kind: "tools", operation: "forbidden", names: ["lookup_order"] }, capture(root(), first, ran())).status).toBe("fail");
  });
  test("finished when it answered afterwards, when the agent recorded its reply or when the answer is such a request", () => {
    for (const captured of [capture(root(), first, ran(), answer()), capture(root("It is on its way."), first, ran())]) {
      expect(captured.ending).toBe("finished"); expect(all(captured, [...REPLY, ...TOOLS])).toEqual(pass([...REPLY, ...TOOLS]));
    }
    for (const name of ["final_result", "final_result_Answer"]) expect(capture(root(), chat(messages(asks(name)))).ending).toBe("finished");
    const hosted = [{ ...asks("web_search"), builtin: true }, { type: "tool_call_response", id: "1", result: {} }, says("It is on its way.")], forced = span("chat", "LLM_GENERATION", { "ai.operationId": "ai.generateObject.doGenerate", "ai.response.object": '{"status":"sent"}', "ai.response.finishReason": "tool-calls" }, { output_payload: '{"status":"sent"}' });
    for (const captured of [capture(root(), chat(messages(...hosted), {}, { "gen_ai.response.finish_reasons": '["stop"]' })), capture(root(), forced)]) { expect(captured.ending).toBe("finished"); expect(all(captured, REPLY)).toEqual(pass(REPLY)); }
    expect(capture(root(""), chat(messages(asks())), ran())).toMatchObject({ ending: "finished", output: { empty: true } });
  });
});

describe("a reply that the capture cut", () => {
  const cut = messages(says(LONG)).slice(0, 110), whole = messages(says(LONG));
  test("decides no check of the reply, and a judge is told that it is only the start", () => {
    const start = LONG.slice(0, 80), raw = JSON.stringify({ choices: [{ message: { role: "assistant", content: LONG }, finish_reason: "stop" }] }).slice(0, 110);
    const inference = (output: string | null) => [root(output), span("chat", "LLM_GENERATION", { "openinference.span.kind": "LLM", "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.content": start, "output.value": raw })];
    for (const [index, captured] of [capture(root(), chat(cut)), capture(...inference(null)), capture(...inference(start)), capture(root(start), chat(whole)), capture(root(`${LONG.slice(0, 60)}...`), chat(whole)), capture(root(`${LONG.slice(0, 60)}…`), chat(whole))].entries()) {
      expect(captured.output).toMatchObject({ doubt: "cut", complete: false });
      expect(all(captured, REPLY)).toEqual(open(REPLY));
      expect(evaluateRule(without, captured).reason).toContain("The captured reply was cut");
      const evidence = judgeEvidence({ kind: "rubric", provider: "local", model: "m", requirements: [{ id: "a", text: "Polite" }] } as never, captured, INPUT);
      // The first three hold JSON that was cut, and nobody knows what its lost part held.
      if (index < 3) { expect(evidence.gap).toContain("could not make sure"); continue; }
      if (evidence.gap !== null) throw new Error(evidence.gap);
      expect(evidence.record.notRecorded).toContain("Only the start of the reply was recorded."); expect(evidence.missing?.reason).toContain("was cut");
    }
  });
  test("is cut as well after a comma, and broken JSON of the model stays a failure", () => {
    const list = "We looked at the shipping records, the warehouse log, the invoice and the return label.";
    expect(capture(root(list.slice(0, 53)), chat(messages(says(list)))).output.doubt).toBe("cut");
    expect(evaluateRule({ kind: "json" }, capture(root(), chat(messages(says('{"id":1,"message":"sent",}'))))).status).toBe("fail");
  });
  test("a long run of white space is read quickly", () => {
    const started = performance.now(); capture(root(`${"Your parcel left. "}${" ".repeat(60_000)}x`), chat(messages(says(`Your parcel left. ${" ".repeat(60_000)}x and more`))));
    expect(performance.now() - started).toBeLessThan(2_000);
  });
  test("is not mistaken for one that ends early or only looks like data", () => {
    const [sentence] = LONG.split(". ");
    for (const [output, spans] of [[`${sentence}.`, [chat(whole)]], [LONG, [chat(whole)]], ["[Note] {draft} all good", [chat(messages(says("[Note] {draft} all good")))]], ['{"status":"sent"}', [chat(messages(says('{"status":"sent"}')))]], ["It is on its way", [chat(messages(says("It is on its way to you.")))]],
      ["Your parcel left the warehouse yesterday", [chat(messages(says("Your parcel left the warehouse yesterday TERMINATE")))]], ["Your parcel left the warehouse yesterday", [chat(messages(says("Your parcel left the warehouse yesterday [1]")))]],
      ["Your parcel is on its way to you...", [chat(messages(says("Your parcel is on its way to you... It should arrive on Friday at the latest.")))]], ['{"id":1,"message":"sent",}', [chat(messages(says('{"id":1,"message":"sent",}')))]], ['{"title":"t","content":"sent"}\n\nLet me know.', [chat(messages(says('{"title":"t","content":"sent"}\n\nLet me know.')))]]] as const) {
      const captured = capture(root(output), ...spans);
      expect([output, captured.output.doubt, evaluateRule(without, captured).status]).toEqual([output, undefined, output.includes("refund") ? "fail" : "pass"]);
    }
  });
});

describe("text that is no reply", () => {
  test("what a model thought is left out in every shape", () => {
    const thought = "The order has shipped, I should say so.", reply = "I cannot find your order.";
    const legacy = span("chat", "LLM_GENERATION", { "llm.request.type": "chat", "gen_ai.completion.0.role": "thinking", "gen_ai.completion.0.content": thought, "gen_ai.completion.1.role": "assistant", "gen_ai.completion.1.content": reply });
    for (const captured of [...["reasoning", "thinking"].map(type => capture(root(), chat(messages({ type, content: thought }, says(reply))))), capture(root(), chat(messages({ type: "blob", content: "c2hpcHBlZA==" }, says(reply)))), capture(root(), legacy)]) {
      expect(captured.output.value).toBe(reply);
      expect(evaluateRule(contains("shipped"), captured).status).toBe("fail");
    }
    expect(normalizeStoredSpan({ name: "chat", span_type: "LLM_GENERATION", input_payload: null, output_payload: null, attributes: JSON.stringify({ "gen_ai.output.messages": messages({ type: "reasoning", content: thought }) }) }).outputPayload || null).toBeNull();
  });
  test("a wrapper around an empty reply is empty", () => {
    for (const output of ['{"output":""}', '{"output":null}', '{"messages":[]}', '[{"role":"assistant","content":""}]', '{"role":"assistant","content":""}', '{"content":{"parts":[],"role":"model"},"id":"x"}', '{"messages":[{"role":"user","content":"Is my refund here?"},{"role":"assistant","content":""}]}',
      '{"output":"","intermediate_steps":[]}', '{"outputs":{"output":""}}', '{"text":""}', '{"messages":[{"type":"human","content":"Is my refund here?"},{"type":"ai","content":""}]}']) {
      const captured = capture(root(output), span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat" }));
      expect([output, ...all(captured, REPLY)]).toEqual([output, ...open(REPLY)]);
    }
    // The same text is an answer if the model wrote it, or if another field holds one.
    expect(all(capture(root('{"messages":[],"answer":"On its way"}'), span("chat", "LLM_GENERATION", { "gen_ai.operation.name": "chat" })), REPLY)).toEqual(pass(REPLY));
    for (const output of ['{"messages":[]}', '{"output":null}', '{"messages":[{"id":1,"subject":"sent"}]}', '{"output":"On its way"}', '{"type":"order","amount":5}', '{"role":"admin"}', "[]", "{}", '{"messages":3}', '[{"role":"assistant","content":"On its way"}]']) {
      expect([output, evaluateRule(without, capture(root(output), chat(messages(says(output))))).status]).toEqual([output, "pass"]);
    }
  });
  test("a hash in place of the reply hides it, unless a tool returned that hash", () => {
    const hash = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
    for (const value of [hash, `sha256:${hash}`]) {
      const captured = capture(root(value), chat(messages(says(value))));
      expect(captured.output.doubt).toBe("hashed"); expect(all(captured, REPLY)).toEqual(open(REPLY)); expect(evaluateRule(without, captured).reason).toContain("hash");
    }
    expect(capture(root(hash), chat(messages(asks())), ran(JSON.stringify({ sha: hash })), answer(messages(says(hash)))).output.doubt).toBeUndefined();
  });
  test("a regrade reads a mask in old evidence as a mask", () => {
    const { masked: _mark, ...output } = capture(root("****"), chat(messages(says("****")))).output, old = { ...capture(root("****"), chat(messages(says("****")))), output } as Snapshot;
    expect(evaluateRule(without, old, { frozenEvidence: true }).status).toBe("inconclusive");
  });
});
