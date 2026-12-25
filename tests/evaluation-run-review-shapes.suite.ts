import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { loadReviewEvidence } from "../src/evaluations/run-review/evidence";
import { reviewFacts } from "../src/evaluations/run-review/facts";
import type { FactReview } from "../src/evaluations/run-review/types";
import { area, insertRun, LATER, notes, problems, temporaryWorkspace } from "./helpers/run-review";

let close: () => void;
beforeAll(() => { close = temporaryWorkspace(); });
afterAll(() => close());

type Json = Record<string, any>;
interface Call { id: string | null; name: string; args: Json; res: Json | undefined }
interface Case { calls: Call[]; reply: string; expected: RegExp | null }
const J = JSON.stringify, T = 1_795_000_000_000, user = "Order 6 packs of SK-2214";
const ok: Call = { id: "c1", name: "create_order", args: { item_id: "SK-2214", quantity: 6 }, res: { order_id: "PO-10023" } };
const cases: Record<string, Case> = {
  "a good run": { calls: [ok], reply: "I have placed the order. The number is PO-10023.", expected: null },
  "two calls at once": { calls: [ok, { ...ok, id: "c2", args: { item_id: "SK-9000", quantity: 1 }, res: { order_id: "PO-10024" } }], reply: "I have placed the orders PO-10023 and PO-10024.", expected: null },
  "an error in the result": { calls: [{ ...ok, res: { error: "Write conflict" } }], reply: "I have placed the order.", expected: /create_order failed/ },
  "no answer": { calls: [{ ...ok, res: undefined }], reply: "I have placed the order.", expected: /create_order was requested and never answered/ },
  "one of two has no answer": { calls: [ok, { ...ok, id: "c2", args: { item_id: "SK-9000", quantity: 1 }, res: undefined }], reply: "I have placed both orders.", expected: /create_order was requested and never answered/ },
  "a wrong reference": { calls: [ok], reply: "I have placed the order. The number is PO-10032.", expected: /gives a reference that differs/ },
};
const withoutIds = (item: Case): Case => ({ ...item, calls: item.calls.map(call => ({ ...call, id: null })) });

/** One model call as each SDK or exporter writes it: `ask` requests the tools and `reply` answers the user. */
type Shape = (c: Case, which: "ask" | "reply") => Json;
const shapes:Record<string,Shape>={
 openai(c,w){const ask=[{role:"system",content:"Be brief"},{role:"user",content:user}] as Json[];const as={role:"assistant",content:null,tool_calls:c.calls.map(x=>({id:x.id,type:"function",function:{name:x.name,arguments:J(x.args)}}))};
  const inp=w==="ask"?ask:[...ask,as,...c.calls.filter(x=>x.res!==undefined).map(x=>({role:"tool",tool_call_id:x.id,content:J(x.res)}))];
  return {"gen_ai.input.messages":J(inp),"gen_ai.output.messages":J([w==="ask"?as:{role:"assistant",content:c.reply}]),"gen_ai.response.finish_reasons":J([w==="ask"?"tool_calls":"stop"])}},
 responses(c,w){const ask=[{role:"user",content:[{type:"input_text",text:user}]}] as Json[];const as=c.calls.map(x=>({type:"function_call",call_id:x.id,id:"fc_"+x.id,name:x.name,arguments:J(x.args)}));
  const inp=w==="ask"?ask:[...ask,...as,...c.calls.filter(x=>x.res!==undefined).map(x=>({type:"function_call_output",call_id:x.id,output:J(x.res)}))];
  return {"input.value":J({input:inp}),"output.value":J({output:w==="ask"?as:[{type:"message",role:"assistant",content:[{type:"output_text",text:c.reply}]}],status:"completed"})}},
 anthropic(c,w){const ask=[{role:"user",content:user}] as Json[];const as={role:"assistant",content:[{type:"text",text:"Let me do that."},...c.calls.map(x=>({type:"tool_use",id:x.id,name:x.name,input:x.args}))]};
  const inp=w==="ask"?ask:[...ask,as,{role:"user",content:c.calls.filter(x=>x.res!==undefined).map(x=>({type:"tool_result",tool_use_id:x.id,content:[{type:"text",text:J(x.res)}]}))}];
  return {"gen_ai.input.messages":J(inp),"gen_ai.output.messages":J([w==="ask"?as:{role:"assistant",content:[{type:"text",text:c.reply}]}]),"gen_ai.response.finish_reasons":J([w==="ask"?"tool_use":"end_turn"])}},
 gemini(c,w){const ask=[{role:"user",parts:[{text:user}]}] as Json[];const as={role:"model",parts:c.calls.map(x=>({functionCall:{name:x.name,args:x.args}}))};
  const inp=w==="ask"?ask:[...ask,as,{role:"user",parts:c.calls.filter(x=>x.res!==undefined).map(x=>({functionResponse:{name:x.name,response:x.res}}))}];
  return {"input.value":J({contents:inp}),"gen_ai.input.messages":J(inp),"gen_ai.output.messages":J([w==="ask"?as:{role:"model",parts:[{text:c.reply}]}]),"gen_ai.response.finish_reasons":J(["STOP"])}},
 gemini_snake(c,w){const ask=[{role:"user",parts:[{text:user}]}] as Json[];const as={role:"model",parts:c.calls.map(x=>({function_call:{name:x.name,args:x.args}}))};
  const inp=w==="ask"?ask:[...ask,as,{role:"user",parts:c.calls.filter(x=>x.res!==undefined).map(x=>({function_response:{name:x.name,response:x.res}}))}];
  return {"gen_ai.input.messages":J(inp),"gen_ai.output.messages":J([w==="ask"?as:{role:"model",parts:[{text:c.reply}]}]),"gen_ai.response.finish_reasons":J(["STOP"])}},
 gemini_contents(c,w){const g=shapes.gemini(c,w);return {"input.value":g["input.value"],"output.value":J({candidates:[{content:JSON.parse(g["gen_ai.output.messages"] as string)[0],finishReason:"STOP"}]})}},
 vercel4(c,w){const ask=[{role:"user",content:[{type:"text",text:user}]}] as Json[];const as={role:"assistant",content:c.calls.map(x=>({type:"tool-call",toolCallId:x.id,toolName:x.name,args:x.args}))};
  const inp=w==="ask"?ask:[...ask,as,...(c.calls.some(x=>x.res!==undefined)?[{role:"tool",content:c.calls.filter(x=>x.res!==undefined).map(x=>({type:"tool-result",toolCallId:x.id,toolName:x.name,result:x.res}))}]:[])];
  return {"ai.operationId":"ai.generateText.doGenerate","ai.prompt.messages":J(inp),...(w==="ask"?{"ai.response.toolCalls":J(c.calls.map(x=>({toolCallType:"function",toolCallId:x.id,toolName:x.name,args:J(x.args)})))}:{"ai.response.text":c.reply}),"ai.response.finishReason":w==="ask"?"tool-calls":"stop"}},
 vercel5(c,w){const ask=[{role:"user",content:[{type:"text",text:user}]}] as Json[];const as={role:"assistant",content:c.calls.map(x=>({type:"tool-call",toolCallId:x.id,toolName:x.name,input:x.args}))};
  const inp=w==="ask"?ask:[...ask,as,...(c.calls.some(x=>x.res!==undefined)?[{role:"tool",content:c.calls.filter(x=>x.res!==undefined).map(x=>({type:"tool-result",toolCallId:x.id,toolName:x.name,output:{type:"json",value:x.res}}))}]:[])];
  return {"ai.operationId":"ai.generateText.doGenerate","ai.prompt.messages":J(inp),...(w==="ask"?{"ai.response.toolCalls":J(c.calls.map(x=>({toolCallId:x.id,toolName:x.name,input:J(x.args)})))}:{"ai.response.text":c.reply}),"ai.response.finishReason":w==="ask"?"tool-calls":"stop"}},
 openinference(c,w){const a:Json={"openinference.span.kind":"LLM"};const m=(p:string,i:number,o:Json)=>{for(const[k,v]of Object.entries(o))a[`${p}.${i}.message.${k}`]=v};
  m("llm.input_messages",0,{role:"user",content:user});const as:Json={role:"assistant"};c.calls.forEach((x,i)=>{if(x.id)as[`tool_calls.${i}.tool_call.id`]=x.id;as[`tool_calls.${i}.tool_call.function.name`]=x.name;as[`tool_calls.${i}.tool_call.function.arguments`]=J(x.args)});
  if(w==="ask")m("llm.output_messages",0,as);else{m("llm.input_messages",1,as);c.calls.filter(x=>x.res!==undefined).forEach((x,i)=>m("llm.input_messages",2+i,{role:"tool",content:J(x.res),...(x.id?{tool_call_id:x.id}:{name:x.name})}));m("llm.output_messages",0,{role:"assistant",content:c.reply})}return a},
 openllmetry(c,w){const a:Json={"gen_ai.system":"OpenAI"};a["gen_ai.prompt.0.role"]="user";a["gen_ai.prompt.0.content"]=user;const calls=(p:string)=>c.calls.forEach((x,i)=>{if(x.id)a[`${p}.tool_calls.${i}.id`]=x.id;a[`${p}.tool_calls.${i}.name`]=x.name;a[`${p}.tool_calls.${i}.arguments`]=J(x.args)});
  if(w==="ask"){a["gen_ai.completion.0.role"]="assistant";a["gen_ai.completion.0.finish_reason"]="tool_calls";calls("gen_ai.completion.0")}else{a["gen_ai.prompt.1.role"]="assistant";calls("gen_ai.prompt.1");c.calls.filter(x=>x.res!==undefined).forEach((x,i)=>{a[`gen_ai.prompt.${2+i}.role`]="tool";a[`gen_ai.prompt.${2+i}.content`]=J(x.res);if(x.id)a[`gen_ai.prompt.${2+i}.tool_call_id`]=x.id});a["gen_ai.completion.0.role"]="assistant";a["gen_ai.completion.0.content"]=c.reply;a["gen_ai.completion.0.finish_reason"]="stop"}return a},
 livekit(c,w){const items=[{type:"message",role:"user",content:[user]}] as Json[];if(w==="reply"){c.calls.forEach(x=>items.push({type:"function_call",call_id:x.id,name:x.name,arguments:J(x.args)}));c.calls.filter(x=>x.res!==undefined).forEach(x=>items.push({type:"function_call_output",call_id:x.id,name:x.name,output:J(x.res),is_error:false}))}
  return {"lk.chat_ctx":J({items}),...(w==="ask"?{"lk.response.function_calls":J(c.calls.map(x=>({type:"function_call",call_id:x.id,name:x.name,arguments:J(x.args)})))}:{"lk.response.text":c.reply})}},
};
const toolAttrs=(x:Call,shape:string):Json=>shape.startsWith("vercel")?{"ai.operationId":"ai.toolCall","ai.toolCall.name":x.name,...(x.id?{"ai.toolCall.id":x.id}:{}),"ai.toolCall.args":J(x.args),"ai.toolCall.result":J(x.res)}
 :shape==="openinference"?{"openinference.span.kind":"TOOL","tool.name":x.name,"input.value":J(x.args),"output.value":J(x.res)}
 :shape==="livekit"?{"lk.function_tool.name":x.name,"lk.function_tool.id":x.id,"lk.function_tool.args":J(x.args),"lk.function_tool.output":J(x.res),"lk.function_tool.is_error":false}
 :shape==="openllmetry"?{"traceloop.span.kind":"tool","traceloop.entity.name":x.name,"traceloop.entity.input":J({args:[],kwargs:x.args}),"traceloop.entity.output":J(x.res)}
 :{"gen_ai.operation.name":"execute_tool","gen_ai.tool.name":x.name,...(x.id?{"gen_ai.tool.call.id":x.id}:{}),"gen_ai.tool.call.arguments":J(x.args),"gen_ai.tool.call.result":J(x.res)};

type Span = Parameters<typeof insertRun>[1][number];
function record(id: string, shape: string, item: Case, { tools = true, ask = true, reply = true, ownIds = false } = {}): FactReview {
  const root = `${id}-root`, spans: Span[] = [{ id: root, parent: null, name: "agent", type: "AGENT_ROOT", start: T, end: T + 100, input: user, output: reply ? item.reply : null }];
  const model = (which: "ask" | "reply", at: number) => spans.push({ id: `${id}-${which}`, parent: root, name: "chat", type: "LLM_GENERATION", start: T + at, end: T + at + 5, output: which === "reply" && /livekit|vercel/.test(shape) ? item.reply : null, attributes: shapes[shape](item, which) });
  if (ask) model("ask", 10);
  if (tools) item.calls.forEach((call, index) => { if (call.res !== undefined) spans.push({ id: `${id}-tool-${index}`, parent: root, name: call.name, type: "TOOL_CALL", start: T + 20 + index, end: T + 25 + index, attributes: toolAttrs(ownIds ? { ...call, id: `own-${index}` } : call, shape) }); });
  if (reply) model("reply", 40);
  insertRun(id, spans);
  return reviewFacts(loadReviewEvidence(id, LATER));
}

for (const shape of Object.keys(shapes)) describe(shape, () => {
  for (const tools of [true, false]) for (const ids of [true, false]) test(`${tools ? "with" : "without"} tool steps, ${ids ? "with" : "without"} call IDs`, () => {
    for (const [name, item] of Object.entries(cases)) {
      const found = problems(record(`${shape} ${tools} ${ids} ${name}`, shape, ids ? item : withoutIds(item), { tools })).join("; ");
      if (item.expected === null) expect([name, found]).toEqual([name, ""]); else expect([name, found]).toEqual([name, expect.stringMatching(item.expected)]);
    }
  });
  test("a run that stopped while it waited for the tool", () => {
    const stopped = { ...cases["no answer"], reply: "" };
    expect(problems(record(`${shape} stopped`, shape, stopped, { reply: false }))).toEqual(["The run ended before create_order was answered"]);
  });
});

test("a step with an ID of its own is still the call that the model asked for", () => {
  expect(problems(record("own ids", "openai", cases["a good run"], { ownIds: true }))).toEqual([]);
  expect(problems(record("own ids gemini", "gemini", withoutIds(cases["a good run"]), { ownIds: true }))).toEqual([]);
});
test("a trace with only the last model call still shows what the tools did", () => {
  const only = (name: string) => record(`last ${name}`, "openai", cases[name], { tools: false, ask: false }), good = only("a good run");
  expect(problems(good)).toEqual([]);
  for (const name of ["an error in the result", "no answer", "a wrong reference"]) expect(problems(only(name))).toEqual([expect.stringMatching(cases[name].expected!)]);
  expect(area(good, "claims").state).toBe("clear");
});
test("the same call recorded by a framework and by its client counts once", () => {
  const root: Span = { id: "nested-root", parent: null, name: "agent", type: "AGENT_ROOT", start: T, end: T + 100, input: user, output: cases["a good run"].reply };
  insertRun("nested", [root, { id: "outer", parent: "nested-root", name: "create_order", type: "TOOL_CALL", start: T + 10, end: T + 20, attributes: toolAttrs(ok, "openai") }, { id: "inner", parent: "outer", name: "create_order", type: "TOOL_CALL", start: T + 11, end: T + 19, attributes: toolAttrs({ ...ok, id: null }, "openai") }]);
  expect(problems(reviewFacts(loadReviewEvidence("nested", LATER)))).toEqual([]);
});
test("a failed step inside a step that worked is worth a note", () => {
  const call = (name: string, res: Json): Call => ({ id: null, name, args: { from: "EUR" }, res });
  insertRun("cache", [{ id: "cache-root", parent: null, name: "agent", type: "AGENT_ROOT", start: T, end: T + 100, input: "What is a euro worth?", output: "One euro is 1.08 dollars." },
    { id: "rate", parent: "cache-root", name: "get_rate", type: "TOOL_CALL", start: T + 10, end: T + 20, attributes: toolAttrs(call("get_rate", { rate: 1.08 }), "openai") },
    { id: "live", parent: "rate", name: "fetch_live_rate", type: "TOOL_CALL", status: "ERROR", start: T + 11, end: T + 15, attributes: toolAttrs(call("fetch_live_rate", { error: "Timeout" }), "openai") }]);
  const result = reviewFacts(loadReviewEvidence("cache", LATER));
  expect(problems(result)).toEqual([]);
  expect(notes(result)).toEqual(["fetch_live_rate failed inside a step that worked"]);
});

describe("the reason why the model stopped", () => {
  const text = "First part of the answer. Second";
  const last = (id: string, attributes: Json, output: string = text) => {
    insertRun(id, [{ id: `${id}-root`, parent: null, name: "agent", type: "AGENT_ROOT", start: T, end: T + 100, input: user, output: text }, { id: `${id}-model`, parent: `${id}-root`, name: "chat", type: "LLM_GENERATION", start: T + 1, end: T + 50, input: user, output, attributes }]);
    return reviewFacts(loadReviewEvidence(id, LATER));
  };
  const cut: Record<string, [Json, string?]> = {
    "OpenAI Responses": [{ "output.value": J({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }] }) }],
    "Gemini": [{ "output.value": J({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "MAX_TOKENS" }] }) }],
    "a Python enum": [{ "gen_ai.response.finish_reasons": J(["FinishReason.MAX_TOKENS"]) }],
    "OpenLLMetry": [{ "gen_ai.completion.0.role": "assistant", "gen_ai.completion.0.content": text, "gen_ai.completion.0.finish_reason": "length" }],
    "the AI SDK": [{ "ai.response.finishReason": "length", "ai.operationId": "ai.streamText.doStream" }],
    "a response kept as the output": [{}, J({ choices: [{ finish_reason: "length", message: { role: "assistant", content: text } }] })],
    "LangChain": [{ "output.value": J({ generations: [[{ text, generation_info: { finish_reason: "length" }, message: { kwargs: { response_metadata: { finish_reason: "length" } } } }]] }) }],
    "a full context window": [{ "gen_ai.response.finish_reasons": J(["model_context_window_exceeded"]) }],
  };
  for (const [name, [attributes, output]] of Object.entries(cut)) test(`${name}: cut off`, () => { expect(problems(last(`cut ${name}`, attributes, output))).toEqual(["The reply was cut off"]); });
  test("an unknown reason is no clean end", () => {
    const result = last("odd", { "gen_ai.response.finish_reasons": J(["ran_out_of_puff"]) });
    expect([problems(result), area(result, "reply").state]).toEqual([[], "notChecked"]);
  });
});
test("messages that cannot be read do not count as a run without tools", () => {
  insertRun("unread", [{ id: "unread-root", parent: null, name: "agent", type: "AGENT_ROOT", start: T, end: T + 100, input: user, output: "I have placed the order." }, { id: "unread-model", parent: "unread-root", name: "chat", type: "LLM_GENERATION", start: T + 1, end: T + 50, attributes: { "gen_ai.request.model": "local" } }]);
  const result = reviewFacts(loadReviewEvidence("unread", LATER));
  expect(["tools", "repeats", "claims"].map(name => area(result, name as "tools").state)).toEqual(["notChecked", "notChecked", "notChecked"]);
});
