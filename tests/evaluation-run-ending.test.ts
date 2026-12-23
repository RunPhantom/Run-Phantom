import { describe, expect, test } from "bun:test";
import type { Rule, RunEnding, SnapshotSpan } from "../src/evaluations/protocol";
import { boundRuleResult, evaluateRule } from "../src/evaluations/rules";
import { withholdPass } from "../src/evaluations/run-ending";
import { snapshotRun } from "../src/evaluations/snapshot";

type Row = Partial<Omit<SnapshotSpan, "attributes">> & { id: string; at: number; end?: number; attributes?: Record<string, unknown> };
const J = JSON.stringify, INPUT = "Refund order 4471";
/** Steps without a parent stand below the root, unless there is none. */
function run(rows: readonly Row[], root: Partial<Row> | null = {}) {
  const spans: Row[] = [...(root ? [{ id: "root", name: "agent", span_type: "AGENT_ROOT", at: 0, end: 1000, input_payload: INPUT, output_payload: "I refunded order 4471.", ...root }] : []), ...rows.map(row => ({ parent_span_id: root ? "root" : null, ...row }))];
  return snapshotRun({ id: "run", name: "agent", started_at: 0, last_updated_at: 1000 } as Parameters<typeof snapshotRun>[0], spans.map(({ at, end, attributes, ...span }): SnapshotSpan =>
    ({ run_id: "run", parent_span_id: null, name: "step", span_type: "INTERNAL", status: "OK", input_payload: null, output_payload: null, ...span, start_time_ms: at, end_time_ms: end ?? at + 5, attributes: J(attributes ?? {}) })));
}
const says = (text: string) => J([{ role: "assistant", parts: [{ type: "text", content: text }] }]);
const model = (id: string, at: number, finish?: string, text = "I refunded order 4471.", more: Partial<Row> = {}): Row => ({ id, at, name: "chat", span_type: "LLM_GENERATION", input_payload: INPUT, output_payload: text, ...more,
  attributes: { "gen_ai.operation.name": "chat", "gen_ai.output.messages": says(text), ...(finish ? { "gen_ai.response.finish_reasons": [finish] } : {}), ...more.attributes } });
const limited = (id: string, at: number, more: Partial<Row> = {}): Row => ({ id, at, name: "chat", span_type: "LLM_GENERATION", status: "ERROR", input_payload: INPUT, ...more, attributes: { "gen_ai.operation.name": "chat", "error.message": "429 You exceeded your current quota", ...more.attributes } });
const tool = (id: string, at: number, more: Partial<Row> = {}): Row => ({ id, at, name: "execute_tool lookup_order", span_type: "TOOL_CALL", ...more, attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order", ...more.attributes } });
const vercel = (id: string, at: number, finish: string, text: string, operation = "ai.generateText.doGenerate"): Row => ({ id, at, name: operation, span_type: "LLM_GENERATION", attributes: { "ai.operationId": operation, "ai.prompt.messages": J([{ role: "user", content: INPUT }]), "ai.response.text": text, "ai.response.finishReason": finish } });

/** None of these asks for more than that something stays away or stays small. */
const absent: Rule[] = [
  { kind: "toolCount", name: "issue_refund", max: 1 }, { kind: "tools", operation: "forbidden", names: ["issue_refund"] }, { kind: "limit", measure: "toolCalls", max: 5 }, { kind: "budget", metric: "durationMs", max: 5000 },
  { kind: "errors", max: 5 }, { kind: "output", operation: "notContains", value: "cannot" }, { kind: "value", from: { in: "response" }, test: { is: "notContains", text: "cannot" } } as Rule,
];
const CUT = "I refunded order 4471. Please note that the";

const finished: Record<string, ReturnType<typeof run>> = {
  "one plain model call": run([model("a", 10, "stop")]),
  "no reason was recorded": run([model("a", 10)]),
  ...Object.fromEntries(["end_turn", "stop_sequence", "STOP", "FinishReason.STOP", "completed", "unknown", "other", "tool-calls"].map(reason => [`the reason ${reason}`, run([model("a", 10, reason)])])),
  "a rate limit, then another try": run([limited("a", 10), model("b", 20, "stop")]),
  "two tries that overlap": run([limited("a", 10, { end: 40 }), model("b", 20, "stop", undefined, { end: 60 })]),
  "a failed tool that the agent dealt with": run([model("a", 10), tool("t", 20, { status: "ERROR" }), model("b", 30, "stop")]),
  "a tool whose own model call failed": run([model("a", 10), tool("t", 20, { end: 30 }), limited("n", 22, { parent_span_id: "t" }), model("b", 40, "stop")]),
  "a call in the middle was cut, and the next one finished": run([model("a", 10, "length", "The order was"), model("b", 20, "stop")]),
  "a reply in two parts, of which only the first was cut": run([model("a", 10, "length", "I refunded "), model("b", 20, "stop", "order 4471.")]),
  "an AI SDK run with a step around the call": run([vercel("inner", 20, "stop", "I refunded order 4471.")].map(row => ({ ...row, parent_span_id: "outer" })).concat([{ ...vercel("outer", 10, "stop", "I refunded order 4471.", "ai.generateText"), end: 50, parent_span_id: "root" }])),
  "calls without a step for the run": run([limited("a", 10), model("b", 20, "stop")], null),
  "a failed first attempt below a web request": run([{ id: "one", at: 10, end: 30, name: "agent", span_type: "AGENT_ROOT", status: "ERROR" }, { id: "two", at: 40, end: 90, name: "agent", span_type: "AGENT_ROOT", output_payload: "I refunded order 4471." }, model("a", 50, "stop", undefined, { parent_span_id: "two" })], { span_type: "INTERNAL", name: "POST /chat" }),
};
const answers = (reply: string, more: Partial<Row> = {}): Row => model("a", 10, "stop", reply, more);
const openInference = (id: string, at: number, output: unknown, more: Partial<Row> = {}): Row => ({ id, at, name: "ChatOpenAI", span_type: "LLM_GENERATION", ...more, attributes: { "openinference.span.kind": "LLM", "output.value": typeof output === "string" ? output : J(output) } });
const LOOK = "Let me look up order 4471 for you first.", asks = (id: string, at: number): Row => model(id, at, "tool_calls", LOOK, { attributes: { "gen_ai.output.messages": J([{ role: "assistant", parts: [{ type: "text", content: LOOK }, { type: "tool_call", id: "c1", name: "lookup_order", arguments: {} }] }]) } });
type Record2 = { id: string; at?: number; end: number; finish?: string };
/** Two model steps in a trace whose outermost step holds no reply. */
const twice = (...records: Record2[]) => run(records.map(({ id, at = 10, end, finish }, index) => model(`m${index}`, at + index, finish, CUT, { end, attributes: { "gen_ai.response.id": id, "otel.scope.name": `library-${index}` } })), { output_payload: null });
const PLAN = "First look up the order, then check the payment, then refund it, and at the end write a short answer to the customer.";
const system = (text: string) => ({ "gen_ai.system_instructions": J([{ type: "text", content: text }]) }), shows = (text: string) => ({ "gen_ai.input.messages": J([{ role: "user", parts: [{ type: "text", content: text }] }]) });
const FORM = J({ status: "incomplete", missing: ["phone number"] }), LONG = "I refunded order 4471 and sent you a mail.";
Object.assign(finished, {
  ...Object.fromEntries([FORM, J({ tasks: [{ status: "incomplete" }] }), J({ machine: "M4", stop_reason: "error" }), J({ role: "x", items: [{ finish_reason: "length" }] })].flatMap((reply, index) => [
    [`the model's own JSON ${index} with a reason`, run([answers(reply)], { output_payload: reply })], [`the model's own JSON ${index} without a reason`, run([model("a", 10, undefined, reply)], { output_payload: reply })],
    [`the model's own JSON ${index} in output.value`, run([openInference("a", 10, reply)], { output_payload: reply })], [`the model's own JSON ${index} from the AI SDK`, run([{ ...vercel("a", 10, "stop", reply), output_payload: reply }], { output_payload: reply })]])),
  "a tool argument that looks like a reason": run([openInference("a", 10, { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [{ function: { name: "set_task", arguments: J({ status: "incomplete" }) }, input: { stop_reason: "length" } }] } }] })]),
  "a short title after the reply was cut": run([model("a", 10, "stop", LONG), model("title", 30, "length", "Refund for")], { output_payload: LONG }),
  "a guardrail beside the reply that may only say one word": run([model("a", 10, "stop", LONG, { end: 40 }), model("guard", 12, "length", "ok", { end: 60 })], { output_payload: LONG }),
  "a guardrail beside the reply that failed": run([model("a", 10, "stop", LONG, { end: 40 }), limited("guard", 12, { end: 60 })], { output_payload: LONG }),
  "a router that failed before another agent answered": run([limited("a", 10), { id: "sub", at: 20, end: 90, name: "agent.subagent", span_type: "INTERNAL" }, model("b", 30, "stop", undefined, { parent_span_id: "sub" })]),
  "an inner agent that failed, and the outer one went on": run([{ id: "inner", at: 5, end: 20, name: "research", span_type: "AGENT_ROOT", status: "ERROR" }, model("a", 30, "stop", LONG)], { output_payload: LONG }),
  "an agent inside a tool that failed, and the outer one went on": run([tool("t", 5, { end: 25 }), { id: "inner", at: 6, end: 20, name: "research", span_type: "AGENT_ROOT", status: "ERROR", parent_span_id: "t" }, model("a", 30, "stop", LONG)], { output_payload: LONG }),
  "an agent inside a silent workflow agent": run([{ id: "inner", at: 5, end: 90, name: "support", span_type: "AGENT_ROOT", output_payload: LONG }, model("a", 10, "stop", LONG, { parent_span_id: "inner" })], { output_payload: null }),
  "a later call that repeats the ID of a cut one": twice({ id: "chatcmpl-1", end: 40, finish: "length" }, { id: "chatcmpl-1", at: 40, end: 60, finish: "stop" }),
  "a cut answer that was asked for again, below a web request": run([model("a", 10, "length", CUT), model("b", 30, "stop", LONG)], { span_type: "INTERNAL", name: "POST /chat", output_payload: null }),
  "a node of a graph failed, and the model dealt with it": run([{ id: "graph", at: 5, end: 95, name: "LangGraph", span_type: "TRACE" }, { id: "node", at: 10, end: 30, name: "try", parent_span_id: "graph", status: "ERROR" }, limited("x", 12, { parent_span_id: "node" }), model("a", 40, "stop", LONG, { parent_span_id: "graph" })], { span_type: "INTERNAL", name: "POST /chat", output_payload: null }),
  ...Object.fromEntries(([["a word", "billing", {}], ["nothing, with a limit of one token", "", { "gen_ai.request.max_tokens": 1 }]] as const).map(([name, text, more]) => [`a classifier that said ${name} at its limit, below a web request`,
    run([model("class", 5, "length", text, { attributes: { ...system("Classify"), ...more } }), model("a", 10, "stop", LONG)], { span_type: "INTERNAL", name: "POST /chat", output_payload: null })])),
  "many labels at a small limit, then the answer": run([...Array.from({ length: 25 }, (_, index) => model(`label${index}`, 5 + index, "length", "", { end: 6 + index, attributes: { ...system("Label"), "gen_ai.request.max_tokens": 1 } })), model("a", 40, "stop", LONG)], { output_payload: null }),
  "a cut text that a short second one finished": run([model("a", 10, "length", CUT), model("b", 30, "stop", "money takes 3 days.", { attributes: { "gen_ai.input.messages": J([{ role: "user", parts: [{ type: "text", content: INPUT }] }, { role: "assistant", parts: [{ type: "text", content: CUT }] }, { role: "user", parts: [{ type: "text", content: "Continue." }] }]) } })], { output_payload: null }),
  "a cut part that the final summary used": run([model("part", 5, "length", "The order was paid on the 3rd and", { attributes: system("Summarize this part") }), model("a", 20, "stop", `${LONG} It was paid on the 3rd of May.`, { attributes: shows("Parts: The order was paid on the 3rd and") })], { output_payload: null }),
  "a helper whose answer could not be parsed after the reply": run([{ id: "graph", at: 2, end: 95, name: "LangGraph", span_type: "TRACE", output_payload: J({ messages: [{ type: "human", content: INPUT }, { type: "ai", content: LONG }] }) }, model("a", 10, "stop", LONG, { parent_span_id: "graph" }),
    { id: "helper", at: 30, end: 60, name: "RunnableSequence", span_type: "TRACE", status: "ERROR", parent_span_id: "graph" }, model("b", 32, "stop", "not json", { parent_span_id: "helper" })], { span_type: "INTERNAL", name: "POST /chat", output_payload: null }),
  "the model's own JSON with results": run([model("a", 10, undefined, J({ results: [{ stop_reason: "length" }], generation: "x", stop_reason: "error" }))], { output_payload: J({ results: [{ stop_reason: "length" }], generation: "x", stop_reason: "error" }) }),
  "a failed agent that was started again, and no model call is recorded": run([{ id: "one", at: 5, end: 20, name: "chat", span_type: "AGENT_ROOT", status: "ERROR" }, { id: "two", at: 30, end: 90, name: "chat", span_type: "AGENT_ROOT", output_payload: LONG }], { span_type: "INTERNAL", name: "POST /chat", output_payload: null }),
  "a retriever inside a graph failed, and the graph dealt with it": run([{ id: "graph", at: 5, end: 95, name: "LangGraph", span_type: "TRACE", output_payload: LONG }, model("a", 10, "stop", LONG, { parent_span_id: "graph" }), { id: "extra", at: 40, end: 50, name: "sources", span_type: "TRACE", parent_span_id: "graph", status: "ERROR" }], { span_type: "INTERNAL", name: "POST /chat", output_payload: null }),
  "a chain below a web request that failed before its first model call, and the next one worked": run([{ id: "one", at: 5, end: 10, name: "retriever", span_type: "TRACE", status: "ERROR" }, { id: "two", at: 20, end: 90, name: "answer", span_type: "TRACE", output_payload: LONG }, model("a", 30, "stop", LONG, { parent_span_id: "two" })], { span_type: "INTERNAL", name: "POST /chat", output_payload: null }),
  "a root chain that failed before its first model call, and the next one worked": run([{ id: "one", at: 0, end: 10, name: "workflow", span_type: "TRACE", status: "ERROR" }, { id: "two", at: 20, end: 90, name: "workflow", span_type: "TRACE", output_payload: LONG }, model("a", 30, "stop", LONG, { parent_span_id: "two" })], null),
  "a paused turn that went on": run([model("a", 10, "pause_turn", "Searching"), model("b", 30, "stop", LONG)], { output_payload: LONG }),
  "a finished call with dropped attributes that states its reason": run([{ ...model("a", 10, "stop", LONG), otlp_evidence: J({ attributes: [], droppedAttributesCount: 3, events: [], droppedEventsCount: 0, capture: {} }) }], { output_payload: LONG }),
  "a title that was cut below a chain": run([model("a", 10, "stop", LONG, { parent_span_id: "chain" }), model("title", 30, "length", "Refund for", { parent_span_id: "chain" }), { id: "chain", at: 0, end: 90, name: "LangGraph", span_type: "TRACE", output_payload: J({ messages: [{ role: "user", content: INPUT }, { role: "assistant", content: LONG }] }) }], null),
  "an early classifier whose word ends the reply": run([model("class", 5, "length", "4471"), model("a", 10, "stop", "I refunded order 4471")], { output_payload: "I refunded order 4471" }),
  "a cut first attempt below a web request": run([{ id: "one", at: 10, end: 30, name: "agent", span_type: "AGENT_ROOT", attributes: { "ai.response.finishReason": "length" } }, { id: "two", at: 40, end: 90, name: "agent", span_type: "AGENT_ROOT", output_payload: LONG }, model("a", 50, "stop", LONG, { parent_span_id: "two" })], { span_type: "INTERNAL", name: "POST /chat" }),
  "an older turn in the output of a graph was cut": run([model("a", 10)], { attributes: { "output.value": J({ messages: [{ type: "ai", content: "x", response_metadata: { finish_reason: "length" } }, { type: "human", content: "go on" }, { type: "ai", content: "y", response_metadata: { finish_reason: "stop" } }] }) } }),
});
const broken: Record<string, [RunEnding, ReturnType<typeof run>]> = {
  "the only model call failed": ["modelFailed", run([limited("a", 10)], { output_payload: "Sorry, something went wrong." })],
  "every try failed": ["modelFailed", run([limited("a", 10), limited("b", 20), limited("c", 30)])],
  "the last call failed after tools ran": ["modelFailed", run([model("a", 10), tool("t", 20), limited("b", 30)])],
  "an SDK reports the failure as a reason": ["modelFailed", run([model("a", 10, "error")])],
  "a step around the failed call ended well": ["modelFailed", run([{ ...vercel("outer", 10, "stop", "Sorry", "ai.generateText"), end: 60 }, limited("inner", 20, { parent_span_id: "outer" })])],
  "only a tool's own call worked afterwards": ["modelFailed", run([limited("a", 10), tool("t", 20, { end: 40 }), model("n", 22, "stop", "ok", { parent_span_id: "t" })])],
  "a failed call without a step for the run": ["failed", run([model("a", 10), limited("b", 20, { end: 25 }), { id: "z", at: 30, name: "flush" }], null)],
  "the run crashed after its reply": ["failed", run([model("a", 10, "stop")], { status: "ERROR" })],
  "the agent inside a silent workflow agent failed": ["failed", run([{ id: "inner", at: 5, end: 90, name: "support", span_type: "AGENT_ROOT", status: "ERROR", output_payload: LONG }, model("a", 10, "stop", LONG, { parent_span_id: "inner" }), tool("t", 20, { parent_span_id: "inner" })], { output_payload: null })],
  "the agent that took over failed": ["failed", run([{ id: "one", at: 5, end: 20, name: "triage", span_type: "AGENT_ROOT" }, model("a", 10, "stop", "handoff", { parent_span_id: "one" }), { id: "two", at: 30, end: 90, name: "billing", span_type: "AGENT_ROOT", status: "ERROR" }, model("b", 40, "stop", LONG, { parent_span_id: "two" })])],
  "the outermost call failed although the inner one worked": ["failed", run([model("inner", 20, "stop", undefined, { parent_span_id: "outer" }), { ...vercel("outer", 10, "stop", "ok", "ai.generateText"), end: 60, status: "ERROR", parent_span_id: null }], null)],
  "a good first attempt and a crashed second one": ["failed", run([model("a", 10, "stop"), { id: "again", at: 1100, end: 1200, parent_span_id: null, span_type: "AGENT_ROOT", status: "ERROR", name: "agent" }])],
  "an agent failed below a web request that answered": ["failed", run([{ id: "one", at: 10, end: 90, name: "agent", span_type: "AGENT_ROOT", status: "ERROR", output_payload: "I refunded order 4471." }, model("a", 50, "stop", undefined, { parent_span_id: "one" })], { span_type: "INTERNAL", name: "POST /chat" })],
  ...Object.fromEntries(["length", "max_tokens", "MAX_TOKENS", "FinishReason.MAX_TOKENS", "max_output_tokens", "incomplete"].map(reason => [`the reason ${reason}`, ["cutOff", run([model("a", 10, reason, CUT)], { output_payload: CUT })]])),
  ...Object.fromEntries(["content_filter", "content-filter", "SAFETY"].map(reason => [`the reason ${reason}`, ["filtered", run([model("a", 10, reason, CUT)], { output_payload: CUT })]])),
  "a streamed reply": ["cutOff", run([model("a", 10, "length", CUT, { attributes: { "gen_ai.is_streaming": true, "gen_ai.output.messages": J([{ role: "assistant", parts: [{ type: "text", content: CUT }], finish_reason: "length" }]) } })], { output_payload: CUT })],
  "the reason stands on the root only": ["cutOff", run([model("a", 10, undefined, CUT)], { output_payload: CUT, attributes: { "ai.response.finishReason": "length" } })],
  "the AI SDK": ["cutOff", run([vercel("a", 10, "length", CUT)], { output_payload: CUT })],
  "indexed attributes": ["cutOff", run([model("a", 10, undefined, CUT, { attributes: { "gen_ai.completion.0.content": CUT, "gen_ai.completion.0.finish_reason": "length" } })], { output_payload: CUT })],
  "a reason inside the whole response": ["cutOff", run([model("a", 10, undefined, CUT, { attributes: { "output.value": J({ choices: [{ finish_reason: "length", message: { role: "assistant", content: CUT } }] }) } })], { output_payload: CUT })],
  "a chain failed, and saving the session worked": ["failed", run([{ id: "chain", at: 0, end: 90, name: "workflow", span_type: "TRACE", status: "ERROR", input_payload: INPUT, output_payload: LONG }, model("a", 10, "stop", LONG, { parent_span_id: "chain" }), { id: "save", at: 95, name: "persist_session" }], null)],
  "a title after a cut reply that a framework wrapped": ["cutOff", run([model("a", 10, "length", CUT), model("title", 30, "stop", "Refund for 4471")], { output_payload: J({ text: CUT }) })],
  "a title after a cut reply with dots": ["cutOff", run([model("a", 10, "length", CUT), model("title", 30, "stop", "Refund for 4471")], { output_payload: `${CUT}…` })],
  "the agent that took over was cut": ["cutOff", run([model("triage", 10, "stop", "handoff"), { id: "sub", at: 20, end: 90, name: "agent.subagent", span_type: "INTERNAL" }, model("b", 30, "length", CUT, { parent_span_id: "sub" })], { output_payload: null })],
  ...Object.fromEntries((["length", "content_filter"] as const).flatMap(reason => ([["the text", LOOK], ["the messages", J([{ role: "user", content: INPUT }, { role: "assistant", content: LOOK }])]] as const).map(([kept, output]) => [`the last call ended with ${reason} before its first word, and the root keeps ${kept} from before`,
    [reason === "length" ? "cutOff" : "filtered", run([asks("a", 10), tool("t", 20), model("b", 30, reason, "", { attributes: { "gen_ai.output.messages": "[]" } })], { output_payload: output })]]))),
  "the call after a finished text ended before its first word": ["cutOff", run([model("a", 10, "stop", LONG), tool("t", 20), model("b", 30, "length", "", { attributes: { "gen_ai.output.messages": "[]" } })], { output_payload: LONG })],
  "a title beside a cut reply in one object": ["cutOff", run([model("a", 10, "length", CUT), model("title", 30, "stop", "Refund for order 4471")], { output_payload: J({ title: "Refund for order 4471", reply: CUT }) })],
  "suggestions beside a cut reply": ["cutOff", run([model("a", 10, "length", CUT), model("more", 30, "stop", "Track my refund, please")], { output_payload: J({ reply: CUT, suggestions: ["Track my refund, please"] }) })],
  ...Object.fromEntries((["length", "content_filter"] as const).flatMap(reason => ([["plan", "answer"], ["draft", "final"]] as const).map(([first, second]) => [`a long ${first} beside an answer that ended with ${reason}`, [reason === "length" ? "cutOff" : "filtered",
    run([{ id: "chain", at: 0, end: 90, name: "LangGraph", span_type: "TRACE", output_payload: J({ [first]: PLAN, [second]: CUT }) }, model("a", 10, "stop", PLAN, { parent_span_id: "chain" }), model("b", 30, reason, CUT, { parent_span_id: "chain" })], null)]]))),
  "longer suggestions beside a cut reply": ["cutOff", run([model("a", 10, "length", CUT), model("more", 30, "stop", PLAN)], { output_payload: J({ reply: CUT, followUps: PLAN }) })],
  "a classifier whose word stands in a repaired reply": ["cutOff", run([model("class", 5, "stop", "refund"), model("a", 10, "length", '{"category":"refund","text":"I ref')], { output_payload: J({ category: "refund", text: "I ref" }) })],
  "a chain that replied and failed before a title was made": ["failed", run([{ id: "chain", at: 0, end: 50, name: "workflow", span_type: "TRACE", status: "ERROR", output_payload: LONG }, model("a", 10, "stop", LONG, { parent_span_id: "chain" }), model("title", 60, "stop", "Refund")], null)],
  ...Object.fromEntries(([["Gemini", { content: { parts: [{ text: CUT }], role: "model" }, finish_reason: "MAX_TOKENS" }], ["Bedrock", { output: { message: { role: "assistant", content: [{ text: CUT }] } }, stopReason: "max_tokens", usage: {} }], ["LlamaIndex", { message: { role: "assistant", content: CUT }, raw: { choices: [{ finish_reason: "length" }] } }],
    ["an AI SDK result", { text: CUT, finishReason: "length", usage: { totalTokens: 9 } }], ["an unnamed Responses object", { output: [], status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }]] as Array<[string, unknown]>).map(([name, response]) => [`the envelope of ${name}`, ["cutOff", run([openInference("a", 10, response)], { output_payload: CUT })]])),
  ...Object.fromEntries((["first", "last"] as const).map(which => [`two libraries recorded a cut call, and only the one that ends ${which} says so`, ["cutOff", twice({ id: "resp-1", end: 40, finish: which === "first" ? "length" : undefined }, { id: "resp-1", end: 45, finish: which === "last" ? "length" : undefined })]])),
  "a cut call beside another, and nobody recorded the reply": ["cutOff", twice({ id: "resp-1", end: 40, finish: "length" }, { id: "resp-2", end: 45, finish: "stop" })],
  ...Object.fromEntries(([["TRACE", "LangGraph"], ["INTERNAL", "workflow"]] as const).map(([span_type, name]) => [`a ${name} step failed below a web request that answered`, ["failed",
    run([{ id: "graph", at: 5, end: 90, name, span_type, status: "ERROR" }, model("a", 10, "stop", LONG, { parent_span_id: "graph" }), { id: "node", at: 60, end: 80, name: "save_refund", parent_span_id: "graph", status: "ERROR" }], { span_type: "INTERNAL", name: "POST /chat", output_payload: null })]])),
  "a title after a cut reply below a web request": ["cutOff", run([model("a", 10, "length", CUT), model("title", 30, "stop", "Refund for 4471", { input_payload: "Write a title" })], { span_type: "INTERNAL", name: "POST /chat", output_payload: null })],
  "a title call with instructions of its own and the same question": ["cutOff", run([model("a", 10, "length", CUT), model("title", 30, "stop", "Refund for 4471", { attributes: { "gen_ai.system_instructions": J([{ type: "text", content: "Write a title" }]) } })], { span_type: "INTERNAL", name: "POST /chat", output_payload: null })],
  "a short cut reply at the end of a conversation, then a title": ["cutOff", run([{ id: "graph", at: 5, end: 60, name: "LangGraph", span_type: "TRACE", output_payload: J({ messages: [{ content: INPUT, type: "human" }, { content: "Order 4471 was", type: "ai" }] }) }, model("a", 10, "length", "Order 4471 was", { parent_span_id: "graph" }), model("title", 30, "stop", "Refund title", { parent_span_id: "graph" })], { span_type: "INTERNAL", name: "POST /chat", output_payload: null })],
  ...Object.fromEntries((["failed", "cutOff"] as const).map(ending => [`the question was put in other words by a chain of its own, and then the answer ${ending === "failed" ? "failed" : "was cut"}`, [ending, run([{ id: "ask", at: 5, end: 20, name: "condense_question", span_type: "TRACE", output_payload: "What is the refund status of order 4471?" }, model("q", 6, "stop", "What is the refund status of order 4471?", { parent_span_id: "ask", attributes: system("Rewrite the question") }),
    { id: "graph", at: 30, end: 90, name: "LangGraph", span_type: "TRACE", ...(ending === "failed" ? { status: "ERROR" } : {}) }, model("a", 40, ending === "failed" ? "stop" : "length", ending === "failed" ? LONG : CUT, { parent_span_id: "graph" })], { span_type: "INTERNAL", name: "POST /chat", output_payload: null })]])),
  "a short filtered reply, then a longer title": ["filtered", run([model("a", 10, "content_filter", "I cannot"), model("title", 30, "stop", "A question about the refund for order 4471", { attributes: system("Write a title") })], { span_type: "INTERNAL", name: "POST /chat", output_payload: null })],
  ...Object.fromEntries(([["only made speech", [{ id: "tts", at: 60, name: "speech", span_type: "LLM_GENERATION", parent_span_id: "voice", attributes: { "gen_ai.operation.name": "text_to_speech", "gen_ai.output.type": "speech" } }]], ["made no model call", []]] as Array<[string, Row[]]>).map(([what, calls]) => [`a chat agent failed below a web request, and a later agent ${what}`, ["failed",
    run([{ id: "chat", at: 5, end: 40, name: "chat", span_type: "AGENT_ROOT", status: "ERROR" }, model("a", 10, "stop", LONG, { parent_span_id: "chat" }), { id: "voice", at: 50, end: 90, name: "voice", span_type: "AGENT_ROOT" }, ...calls], { span_type: "INTERNAL", name: "POST /chat", output_payload: null })]])),
  "the question was put in other words below a web request, and the main chain failed before its first model call": ["failed", run([{ id: "ask", at: 5, end: 20, name: "condense_question", span_type: "TRACE", output_payload: LONG }, model("q", 6, "stop", LONG, { parent_span_id: "ask" }), { id: "chain", at: 30, end: 40, name: "RetrievalQA", span_type: "TRACE", status: "ERROR" }], { span_type: "INTERNAL", name: "POST /chat", output_payload: null })],
  "a root chain failed before its first model call, and a session was saved": ["failed", run([{ id: "chain", at: 0, end: 10, name: "workflow", span_type: "TRACE", status: "ERROR", input_payload: INPUT }, { id: "save", at: 20, name: "persist_session" }], null)],
  "a title was made in a chain of its own that has an output": ["cutOff", run([model("a", 10, "length", CUT), { id: "chain", at: 29, end: 60, name: "title_chain", span_type: "TRACE", output_payload: "Refund for order 4471, asked for today" }, model("title", 30, "stop", "Refund for order 4471, asked for today", { parent_span_id: "chain", attributes: system("Write a title") })], { span_type: "INTERNAL", name: "POST /chat", output_payload: null })],
  "a title call that was shown the cut reply": ["cutOff", run([model("a", 10, "length", CUT), model("title", 30, "stop", "Refund for 4471", { attributes: shows(`Name this conversation: ${CUT}`) })], { span_type: "INTERNAL", name: "POST /chat", output_payload: null })],
  "a helper chain failed, and nobody recorded the reply": ["failed", run([model("a", 10, "stop", LONG), { id: "helper", at: 30, end: 60, name: "RunnableSequence", span_type: "TRACE", status: "ERROR" }, model("b", 32, "stop", "not json", { parent_span_id: "helper" })], { output_payload: null })],
  "a graph below a web request holds the cut reply": ["cutOff", run([{ id: "graph", at: 5, end: 50, name: "LangGraph", span_type: "TRACE", output_payload: J({ answer: CUT }) }, model("a", 10, "length", CUT, { parent_span_id: "graph" }), model("title", 60, "stop", "Refund for 4471", { attributes: system("Write a title") })], { span_type: "INTERNAL", name: "POST /chat", output_payload: null })],
  "a cut reply that the app marked up": ["cutOff", run([model("a", 10, "length", CUT), model("title", 30, "stop", "Refund for 4471", { input_payload: "Write a title" })], { output_payload: `<p>${CUT}</p><p>Was this helpful?</p>` })],
  ...Object.fromEntries(([["a choice event", { events: [["gen_ai.choice", { finish_reason: "max_tokens", message: "x" }]] }], ["a content event", { events: [["gen_ai.content.completion", { "gen_ai.event.content": J([{ role: "assistant", content: CUT, finish_reason: "length" }]) }]] }]] as const).map(([name, { events }]) => [name, ["cutOff",
    run([{ ...model("a", 10, undefined, CUT), otlp_evidence: J({ attributes: [], droppedAttributesCount: 0, events: events.map(([event, attributes]) => ({ name: event, timeUnixNano: "1", droppedAttributesCount: 0, attributes: Object.entries(attributes).map(([key, stringValue]) => ({ key, value: { stringValue } })) })), droppedEventsCount: 0, capture: {} }) }], { output_payload: CUT })]])),
  "the events attribute of Pydantic AI": ["cutOff", run([model("a", 10, undefined, CUT, { attributes: { events: J([{ "event.name": "gen_ai.user.message", role: "user", content: INPUT }, { "event.name": "gen_ai.choice", finish_reason: "length", message: { role: "assistant", content: CUT } }]) } })], { output_payload: CUT })],
  ...Object.fromEntries(([["MAX_TOKENS", { content: { parts: [{ text: CUT }], role: "model" }, finish_reason: "MAX_TOKENS" }, "cutOff"], ["SAFETY", { error_code: "SAFETY" }, "filtered"]] as const).map(([name, response, ending]) => [`Google ADK without the inner call, ${name}`, [ending, run([{ id: "a", at: 10, name: "call_llm", span_type: "INTERNAL", attributes: { "gen_ai.system": "gcp.vertex.agent", "gcp.vertex.agent.llm_response": J(response) } }], { output_payload: CUT })]])),
  ...Object.fromEntries((["cancelled", "in_progress"] as const).map(status => [`a Responses object that is ${status}`, [status === "cancelled" ? "modelFailed" : "paused", run([openInference("a", 10, { object: "response", status, output: [{ type: "message", content: [{ type: "output_text", text: CUT }] }] })], { output_payload: CUT })]])),
  ...Object.fromEntries(([["pause_turn", "paused"], ["time_limit", "paused"], ["MALFORMED_RESPONSE", "modelFailed"], ["UNEXPECTED_TOOL_CALL", "modelFailed"], ["malformed_tool_use", "modelFailed"], ["USER_CANCEL", "modelFailed"], ["abort", "modelFailed"], ["insufficient_system_resource", "modelFailed"], ["LANGUAGE", "filtered"], ["MODEL_ARMOR", "filtered"], ["ERROR_TOXIC", "filtered"], ["['length']", "cutOff"]] as const).map(([reason, ending]) => [`the reason ${reason}`, [ending, run([model("a", 10, reason, CUT)], { output_payload: CUT })]])),
  "Llama on Bedrock": ["cutOff", run([openInference("a", 10, { generation: CUT, prompt_token_count: 9, stop_reason: "length" })], { output_payload: CUT })],
  "Titan on Bedrock": ["cutOff", run([openInference("a", 10, { inputTextTokenCount: 5, results: [{ outputText: CUT, completionReason: "LENGTH" }] })], { output_payload: CUT })],
  "a prompt that Gemini refused": ["filtered", run([openInference("a", 10, { candidates: null, prompt_feedback: { block_reason: "SAFETY" } })], { output_payload: "" })],
  "attributes of the last call were dropped": ["unreadable", run([{ ...model("a", 10), otlp_evidence: J({ attributes: [], droppedAttributesCount: 3, events: [], droppedEventsCount: 0, capture: {} }) }])],
  "Vertex AI": ["cutOff", run([model("a", 10, "FINISH_REASON_MAX_TOKENS", CUT)], { output_payload: CUT })],
  "Ollama": ["cutOff", run([openInference("a", 10, { model: "llama", message: { role: "assistant", content: CUT }, done: true, done_reason: "length" })], { output_payload: CUT })],
  "Cohere": ["cutOff", run([model("a", 10, "ERROR_LIMIT", CUT)], { output_payload: CUT })],
  "the Responses API stopped early": ["cutOff", run([openInference("a", 10, { object: "response", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "message", content: [{ type: "output_text", text: CUT }] }] })], { output_payload: CUT })],
  "the Responses API failed": ["modelFailed", run([openInference("a", 10, { object: "response", status: "failed", output: [] })])],
  "LangChain": ["cutOff", run([openInference("a", 10, { generations: [[{ text: CUT, message: { lc: 1, kwargs: { content: CUT, response_metadata: { stop_reason: "max_tokens" } } } }]] })], { output_payload: CUT })],
  "Anthropic": ["cutOff", run([openInference("a", 10, { type: "message", role: "assistant", stop_reason: "max_tokens", content: [{ type: "text", text: CUT }] })], { output_payload: CUT })],
  "a title call failed after the reply": ["modelFailed", run([model("a", 10, "stop", LONG), limited("title", 30)], { output_payload: LONG })],
  "a title was made after the cut reply": ["cutOff", run([model("a", 10, "length", CUT), model("title", 30, "stop", "Refund for 4471")], { output_payload: CUT })],
};

/** Calls that can only return pictures, sound or labels. None of them can answer for the agent. */
const side: Record<string, (id: string, at: number, more?: Partial<Row>) => Row> = {
  speech: (id, at, more) => ({ id, at, name: "ai.generateSpeech", span_type: "LLM_GENERATION", attributes: { "ai.operationId": "ai.generateSpeech", "ai.model.id": "tts-1" }, ...more }),
  picture: (id, at, more) => ({ id, at, name: "chat", span_type: "LLM_GENERATION", attributes: { "gen_ai.operation.name": "chat", "gen_ai.request.model": "dall-e-3" }, ...more }),
  moderation: (id, at, more) => ({ id, at, name: "OpenAI", span_type: "LLM_GENERATION", output_payload: MODERATED, attributes: { "openinference.span.kind": "LLM", "llm.model_name": "omni-moderation-latest", "output.value": MODERATED }, ...more }),
};
const MODERATED = J({ id: "modr-1", model: "omni-moderation-latest", results: [{ flagged: false }] });
const ONE = "First, the order was paid with a card on the 3rd and then", TWO = "The refund was made in full to the same card.", THREE = "It takes three days until you see the money.";
const section = (id: string, at: number, text: string, finish = "stop") => model(id, at, finish, text, { attributes: shows(`Section ${id} for ${INPUT}`) }), joined = (...parts: string[]) => ({ output_payload: parts.join("\n\n") });
const raised = (at: number, code = 0, more: object[] = []) => ({ status: "OK", otlp_evidence: J({ status: { code, message: null }, events: [{ name: "exception", timeUnixNano: `${at}000000`, attributes: [{ key: "exception.type", value: { stringValue: "ValueError" } }, ...more] }] }) });
const asked = model("a", 10, "tool_calls", "", { attributes: { "gen_ai.output.messages": J([{ role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "lookup_order", arguments: {} }] }]) } });
const SORRY = { output_payload: "Sorry, an error occurred. Please try again later." };
Object.assign(broken, {
  "a cut section in a joined reply": ["cutOff", run([section("1", 10, ONE, "length"), section("2", 20, TWO), section("3", 30, THREE)], joined(ONE, TWO, THREE))],
  "a filtered section that was written beside the others": ["filtered", run([section("1", 10, ONE, "content_filter"), section("2", 11, TWO), section("3", 12, THREE)], joined(ONE, TWO, THREE))],
  "a section that failed and was left out": ["modelFailed", run([limited("1", 10, { attributes: shows(`Section 1 for ${INPUT}`) }), section("2", 20, TWO), section("3", 30, THREE)], joined(TWO, THREE))],
  "a cut reply whose formatting the agent changed, and a longer side call that was shown it": ["cutOff", run([model("a", 10, "length", "**I refunded** order 4471. Please"), model("b", 30, "stop", "Where is my refund? | How long does it take? | Can I cancel order 4471?", { attributes: shows("Suggest questions about: **I refunded** order 4471. Please") })], { output_payload: "I refunded order 4471. Please" })],
  "a crashed tool and a fixed apology": ["failed", run([asked, tool("t", 20, { status: "ERROR" })], SORRY)],
  "an exception on the agent after its reply, without a status": ["failed", run([model("a", 10, "stop")], raised(900))],
  "an exception on a model call without a reply or a status": ["modelFailed", run([{ ...limited("a", 10), attributes: { "gen_ai.operation.name": "chat" }, ...raised(12) }], SORRY)],
  ...Object.fromEntries([undefined, "unknown"].map(reason => [`a text that stops inside a sentence for the reason ${reason}`, ["unreadable", run([model("a", 10, reason, CUT)], { output_payload: CUT })]])),
  "a reason only in the last message of the agent": ["cutOff", run([model("a", 10, undefined, LONG)], { output_payload: null, attributes: { "gen_ai.output.messages": J([{ role: "assistant", parts: [{ type: "text", content: LONG }], finish_reason: "length" }]) } })],
  ...Object.fromEntries(([[2, "cutOff"], ["3", "filtered"], [9, "modelFailed"], ["sensitive", "filtered"], ["max-tokens", "cutOff"]] as const).map(([reason, ending]) => [`the reason ${reason}`, [ending, run([model("a", 10, undefined, LONG, { attributes: { "gen_ai.completion.0.finish_reason": reason } })], { output_payload: LONG })]])),
});
const lastSays = (finish_reason: string) => J([{ role: "assistant", parts: [{ type: "text", content: LOOK }], finish_reason }]);
const quiet = (id: string, at: number, reason: string, more: Row["attributes"] = {}): Row => ({ id, at, name: "chat", span_type: "LLM_GENERATION", attributes: { "gen_ai.operation.name": "chat", "gen_ai.response.finish_reasons": [reason], ...more } });
Object.assign(broken, {
  ...Object.fromEntries(([["length", "stop", "cutOff"], ["length", "tool_call", "cutOff"], ["content_filter", "stop", "filtered"], ["error", "stop", "modelFailed"]] as const).map(([own, last, ending]) => [`the agent says ${own} and its last message says ${last}`,
    [ending, run([{ ...asked, attributes: { "gen_ai.operation.name": "chat", "gen_ai.output.messages": asked.attributes!["gen_ai.output.messages"] } }, tool("t", 20), { id: "b", at: 30, name: "chat", span_type: "LLM_GENERATION", attributes: { "gen_ai.operation.name": "chat" } }], { output_payload: LOOK, attributes: { "gen_ai.response.finish_reasons": [own], "gen_ai.output.messages": lastSays(last) } })]])),
  ...Object.fromEntries([128009, 0, 1, 2].map(number => [`the number ${number} beside a reason in the response`, ["cutOff", run([{ ...openInference("a", 10, { choices: [{ finish_reason: "length", message: { role: "assistant", content: CUT } }] }), attributes: { "openinference.span.kind": "LLM", "llm.stop_reason": number, "output.value": J({ choices: [{ finish_reason: "length", message: { role: "assistant", content: CUT } }] }) } }], { output_payload: CUT })]])),
  ...Object.fromEntries((["length", "content_filter"] as const).map(reason => [`a call stopped by ${reason} that also recorded an exception, and then a title`, [reason === "length" ? "cutOff" : "filtered",
    run([{ ...quiet("a", 10, reason), ...raised(12, 0, [{ key: "exception.escaped", value: { stringValue: "False" } }]) }, model("title", 30, "stop", "Refund for order 4471")], { output_payload: null })]])),
  ...Object.fromEntries([[20, 30], [30, 20]].map(([bad, good]) => [`one of two calls of the same tool crashed at ${bad}`, ["failed", run([asked, tool("t", bad!, { status: "ERROR", input_payload: J({ id: 1 }) }), tool("u", good!, { input_payload: J({ id: 2 }) })], SORRY)]])),
  "an exception on a model call that Python says did not leave the step": ["modelFailed", run([{ ...limited("a", 10), attributes: { "gen_ai.operation.name": "chat" }, ...raised(12, 0, [{ key: "exception.escaped", value: { stringValue: "False" } }]) }], SORRY)],
  "a section that was filtered before its first word and left out": ["filtered", run([quiet("1", 10, "content_filter", shows(`Section 1 for ${INPUT}`)), section("2", 20, TWO), section("3", 30, THREE)], joined(TWO, THREE))],
  ...Object.fromEntries([[20, 30], [30, 20]].map(([bad, good]) => [`one of two tools crashed at ${bad} and no model call followed`, ["failed", run([asked, tool("t", bad!, { status: "ERROR" }), tool("u", good!, { attributes: { "gen_ai.tool.name": "check_stock" } })], SORRY)]])),
});
Object.assign(finished, {
  "a guard that failed before a joined report": run([limited("g", 10, { attributes: { ...shows(INPUT), ...system("Is this safe?") } }), { ...section("2", 20, TWO), attributes: { ...section("2", 20, TWO).attributes, ...system("Write a section.") } }, { ...section("3", 30, THREE), attributes: { ...section("3", 30, THREE).attributes, ...system("Write a section.") } }], joined(TWO, THREE)),
  "an exception that a retry inside a model call recorded, without the text": run([{ ...quiet("a", 10, "stop"), ...raised(12, 0, [{ key: "exception.escaped", value: { stringValue: "False" } }]) }]),
  "a token number as the stop reason": run([model("a", 10, "stop", LONG, { attributes: { "llm.stop_reason": 2 } })], { output_payload: LONG }),
  "sections that are all whole": run([section("1", 10, `${ONE} sent.`), section("2", 20, TWO)], joined(`${ONE} sent.`, TWO)),
  "a section that failed and was written again": run([limited("1", 10, { attributes: shows(`Section 1 for ${INPUT}`) }), section("2", 20, TWO), section("1b", 30, THREE), { ...section("1", 40, `${ONE} sent.`), id: "again" }], joined(`${ONE} sent.`, TWO, THREE)),
  "a cut section that was asked again and is whole": run([section("1", 10, ONE, "length"), { ...section("1", 20, `${ONE} it was sent.`), id: "again" }, section("2", 30, TWO)], joined(`${ONE} it was sent.`, TWO)),
  "a cut section that the next call continued": run([section("1", 10, ONE, "length"), model("c", 20, "stop", " it was sent to you.", { attributes: shows(`Go on: ${ONE}`) }), section("2", 30, TWO)], joined(`${ONE} it was sent to you.`, TWO)),
  "a tool that worked and whose result the agent wrote itself": run([asked, tool("t", 20)], { output_payload: "Order 4471 is paid." }),
  "a tool that crashed and worked when it was called again": run([asked, tool("t", 20, { status: "ERROR" }), tool("u", 30)], { output_payload: "Order 4471 is paid." }),
  "an exception that the agent noted before it tried again": run([limited("a", 10), model("b", 20, "stop")], raised(16)),
  "an exception on a step that states that it is fine": run([model("a", 10, "stop")], raised(900, 1)),
  "an exception that did not leave the step": run([model("a", 10, "stop")], raised(900, 0, [{ key: "exception.escaped", value: { boolValue: false } }])),
  "the reason 1": run([model("a", 10, undefined, LONG, { attributes: { "gen_ai.completion.0.finish_reason": 1 } })], { output_payload: LONG }),
});

describe("a call that cannot reply says nothing about the reply", () => {
  for (const [kind, call] of Object.entries(side)) test(kind, () => {
    const sorry = { output_payload: "Sorry, something went wrong." }, silent = { output_payload: null };
    expect(run([limited("a", 10), call("s", 20)], sorry).ending).toBe("modelFailed");
    const cut = run([model("a", 10, "length", CUT), call("s", 20)], silent);
    expect(cut.ending).toBe("cutOff");
    expect(cut.output.value).toBe(CUT);
    // The other way round, a good reply stays one when the call beside it fails.
    expect(run([model("a", 10, "stop"), call("s", 20, { status: "ERROR" })]).ending).toBe("finished");
    // Where nothing else was asked, it is the work of the agent. A model that one of its tools asked does not change that.
    expect(run([call("s", 20, { status: "ERROR" })], silent).ending).toBe("modelFailed");
    const inTool = [tool("t", 10, { end: 19 }), model("n", 12, "stop", "A text for the picture.", { parent_span_id: "t" })];
    expect(run([...inTool, call("s", 20, { status: "ERROR" })], { output_payload: "Done." }).ending).toBe("modelFailed");
    // Nor does it make up for an agent that ended in an error, below a request or as a chain of its own.
    const crashed: Row = { id: "agent", at: 5, end: 18, name: "agent", span_type: "AGENT_ROOT", status: "ERROR" };
    expect(run([crashed, call("s", 20)], { span_type: "INTERNAL", name: "POST /chat" }).ending).toBe("failed");
    expect(run([{ ...crashed, span_type: "INTERNAL", name: "chain" }, model("a", 10, "stop", undefined, { parent_span_id: "agent" }), call("s", 20)], null).ending).toBe("failed");
    // A chain that made nothing but such a call did its work there. Saving the session afterwards does not make up for its error.
    expect(run([{ ...crashed, span_type: "INTERNAL", name: "chain" }, call("s", 10, { parent_span_id: "agent" }), { id: "save", at: 30, name: "persist_session" }], null).ending).toBe("failed");
  });
});
describe("a run that finished", () => {
  for (const [name, snapshot] of Object.entries(finished)) test(name, () => {
    expect(snapshot.complete).toBe(true);
    expect(snapshot.ending).toBe("finished");
    expect(evaluateRule({ kind: "budget", metric: "durationMs", max: 5000 }, snapshot).status).toBe("pass");
  });
  test("passes every check that asks for something to stay away", () => {
    for (const rule of absent) expect(evaluateRule(rule, finished["one plain model call"]), rule.kind).toMatchObject({ status: "pass" });
  });
});
describe("a run that broke off passes no check", () => {
  for (const [name, [ending, snapshot]] of Object.entries(broken)) test(name, () => {
    expect(snapshot.complete).toBe(true);
    expect(snapshot.ending).toBe(ending);
    for (const rule of absent) expect(evaluateRule(rule, snapshot).status, rule.kind).not.toBe("pass");
    const held = evaluateRule({ kind: "budget", metric: "durationMs", max: 5000 }, snapshot);
    expect(held).toMatchObject({ status: "inconclusive", score: null });
    expect(held.reason).toMatch(/The agent did not finish, so this run cannot pass a check\.$|it is not known whether the agent finished\.$/);
  });
  test("what it did wrong still fails", () => {
    const twice = run([model("a", 10), tool("t", 20), tool("u", 30), limited("b", 40)]);
    expect(evaluateRule({ kind: "toolCount", name: "lookup_order", max: 1 }, twice).status).toBe("fail");
    expect(evaluateRule({ kind: "output", operation: "notContains", value: "refunded" }, broken["the reason length"][1]).status).toBe("fail");
  });
});
test("many cut calls that were all asked again later take no time", () => {
  const count = 900, input = (index: number) => ({ "gen_ai.input.messages": J([{ role: "user", parts: [{ type: "text", content: `${index} ${"x".repeat(3000)}` }] }]) });
  const spans = [...Array.from({ length: count }, (_, index) => model(`a${index}`, 10 + index * 2, "length", CUT, { end: 11 + index * 2, attributes: input(index) })), ...Array.from({ length: count }, (_, index) => model(`b${index}`, 5000 + index * 2, "stop", LONG, { end: 5001 + index * 2, attributes: input(index) }))];
  const started = performance.now();
  expect(run(spans, { output_payload: null, end: 9000 }).ending).toBe("finished");
  expect(performance.now() - started).toBeLessThan(5000);
});
test("a long prompt does not hide why the model stopped, and a call that cannot be read is no proof", () => {
  const long = (whole: string | null) => snapshotRun({ id: "run", name: "agent", started_at: 0, last_updated_at: 9 } as Parameters<typeof snapshotRun>[0], [
    { id: "root", run_id: "run", parent_span_id: null, name: "agent", span_type: "AGENT_ROOT", status: "OK", input_payload: INPUT, output_payload: CUT, start_time_ms: 0, end_time_ms: 9, attributes: "{}" },
    { id: "a", run_id: "run", parent_span_id: "root", name: "chat", span_type: "LLM_GENERATION", status: "OK", input_payload: null, output_payload: null, start_time_ms: 1, end_time_ms: 5, attributes: null,
      unavailable: { input: false, output: false, attributes: true } as SnapshotSpan["unavailable"], whole: { attributes: whole, receipt: "" } }]);
  const reply = (finish: string) => J({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": says(CUT), "gen_ai.response.finish_reasons": [finish] });
  expect([reply("stop"), reply("length"), null].map(whole => long(whole).ending)).toEqual(["finished", "cutOff", "unreadable"]);
  expect(evaluateRule({ kind: "output", operation: "notContains", value: "cannot" }, long(null)).status).toBe("inconclusive");
});
test("a long answer of a judge gives way, and not the reason", () => {
  const passed = { ...evaluateRule({ kind: "errors", max: 0 }, finished["one plain model call"]), source: "llm" as const, evaluatorVersion: "rubric:2", score: 0.9, reason: "Ответ ".repeat(80) };
  const held = boundRuleResult(withholdPass(passed, broken["the reason length"][1]));
  expect(held).toMatchObject({ status: "inconclusive", score: 0.9 });
  expect(held.reason).toStartWith("The reply was cut off, because the model reached its output limit. The agent did not finish, so this run cannot pass a check. The judge said: Ответ");
});
test("saved evidence without an ending passes nothing when it is graded again", () => {
  const { ending: _ending, ...old } = finished["one plain model call"];
  expect(evaluateRule({ kind: "errors", max: 0 }, old, { frozenEvidence: true })).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("before Run Phantom recorded how a run ended") });
  expect(evaluateRule({ kind: "errors", max: 0 }, finished["one plain model call"], { frozenEvidence: true }).status).toBe("pass");
});
