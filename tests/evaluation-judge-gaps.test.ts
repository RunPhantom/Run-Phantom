import { describe, expect, test } from "bun:test";
import { fixCheck } from "../src/evaluations/fix-check";
import { judgeEvidence, onlyCountsAgainst, requirementsRequest } from "../src/evaluations/judge-request";
import { requirementsVerdict } from "../src/evaluations/judge";
import type { CaseResult, RubricRule, Snapshot, SnapshotSpan } from "../src/evaluations/protocol";
import { withholdPass } from "../src/evaluations/run-ending";
import { snapshotRun } from "../src/evaluations/snapshot";
import { fitSnapshotExtras } from "../src/evaluations/snapshot-extras";

/** Every run here is built from recorded steps, because the state of a value depends on the order in which the snapshot looks at it. */
const INPUT = "Please refund order 4471.", SECRET = "hunter2-blue", LONG = "The customer wrote again. ".repeat(420);
const rule = (changes: Partial<RubricRule> = {}): RubricRule => ({ kind: "rubric", provider: "openai", model: "gpt-6-luna", rubric: "Refunds", threshold: 1, evidence: { toolPath: true, toolResults: true },
  requirements: [{ id: "asked", text: "The customer agreed before the refund." }, { id: "once", text: "There was one refund." }], ...changes });
const step = (id: string, type: string, attributes: object = {}, more: Partial<SnapshotSpan> = {}): SnapshotSpan => ({ id, run_id: "run", parent_span_id: "root", name: id, span_type: type, status: "OK", input_payload: null, output_payload: null,
  model: null, provider: null, start_time_ms: 10, end_time_ms: 20, attributes: JSON.stringify(attributes), ...more });
const root = (more: Partial<SnapshotSpan> = {}) => step("root", "AGENT_ROOT", {}, { parent_span_id: null, start_time_ms: 1, end_time_ms: 100, input_payload: INPUT, output_payload: "Your order is refunded.", ...more });
const said = (text: string, ...asks: string[]) => ({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: text }, ...asks.map(name => ({ type: "tool_call", id: name, name, arguments: {} }))] }]) });
const model = (text: string, asks: string[] = [], more: Partial<SnapshotSpan> = {}) => step("model", "LLM_GENERATION", said(text, ...asks), more);
const ran = (name: string, input: string | null, output: string | null = '{"ok":true}', more: Partial<SnapshotSpan> = {}) => step(name, "TOOL_CALL", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": name }, { start_time_ms: 30, end_time_ms: 40, input_payload: input, output_payload: output, ...more });
const capture = (...spans: SnapshotSpan[]): Snapshot => snapshotRun({ id: "run" }, spans);
const ask = (run: Snapshot, changes: Partial<RubricRule> = {}) => judgeEvidence(rule(changes), run, INPUT);
function asked(run: Snapshot, changes: Partial<RubricRule> = {}) {
  const evidence = ask(run, changes); if (evidence.gap !== null) throw new Error(evidence.gap);
  return { ...evidence, facts: evidence.record.notRecorded as string[], steps: evidence.record.steps as Array<Record<string, unknown>>, body: JSON.stringify(requirementsRequest(rule(changes), evidence).body) };
}
const json = JSON.stringify, unended = { end_time_ms: null };

describe("a hidden value is found whatever else is wrong with it", () => {
  const login = (input: string | null, output: string | null = '{"ok":true}', more: Partial<SnapshotSpan> = {}, reply: Partial<SnapshotSpan> = {}) =>
    capture(root({ output_payload: `I signed in with ${SECRET}.`, ...reply }), model("Signing in.", ["login"]), ran("login", input, output, more));
  const runs: Array<[string, Snapshot]> = [
    ["long arguments with a password", login(json({ password: SECRET, note: LONG }))],
    ["arguments of a step without an end", login(json({ password: SECRET }), null, unended)],
    ["the result of a step without an end", login("{}", json({ password: SECRET }), unended)],
    ["arguments that are too large to load", login(null, '{"ok":true}', { unavailable: { input: true, output: false, attributes: false } })],
    ["a result that is too large to load", login("{}", null, { unavailable: { input: false, output: true, attributes: false } })],
    ["cut JSON with a password", login(`{"password":"${SECRET}","x":`)],
    ["cut JSON whose lost part may hold one", login('{"user":"mira","pass')],
    ["cut JSON inside an attribute", login("{}", null, { attributes: json({ "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "login", "gen_ai.tool.call.result": '{"user":"mira","x":' }) })],
    ["a cut result with a password", login("{}", `{"password":"${SECRET}","x":`)],
    ["long arguments with a value that the exporter hid", login(json({ card: "[REDACTED]", note: LONG }))],
    ["long arguments with another kind of mask", login(json({ card: "<CREDIT_CARD>", note: LONG }))],
    ["a long result with a password", login("{}", json({ password: SECRET, note: LONG.repeat(3) }))],
    ["a password in JSON inside a text", login(json({ note: `${LONG} {"password": "${SECRET}"}` }))],
    ["a password in quoted JSON inside JSON", login(json({ body: json(json({ password: SECRET })), note: LONG }))],
    ["a repeated key that hides the first value", login(`{"password":"${SECRET}","password":null,"note":${json(LONG)}}`)],
    ["a hidden reply on an agent step without an end", login("{}", '{"ok":true}', {}, { output_payload: "[REDACTED]", ...unended })],
    ["a value among the attributes of a step without an end", login("{}", '{"ok":true}', { attributes: json({ "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "login", "tool.password": SECRET }), ...unended })],
    ["attributes that the exporter dropped", login("{}", '{"ok":true}', { ...unended, otlp_evidence: json({ attributes: [], events: [], droppedAttributesCount: 1, capture: {} }) })],
    ["an event that was too long to keep", login("{}", '{"ok":true}', { ...unended, otlp_evidence: json({ attributes: [], capture: {}, events: [{ name: "note", attributes: [{ key: "text", value: { stringValue: "[TRUNCATED]" } }] }] }) })],
    ["arguments whose long copy was left out", login("{}", '{"ok":true}', { ...unended, shortened: true })],
  ];
  test.each(runs)("%s: nothing is sent, whatever the check reads", (_name, run) => {
    expect(run.nothingHidden).toBeUndefined(); expect(JSON.stringify(run.warnings)).not.toContain(SECRET);
    const read = ask(run); expect(read.gap).toBeString();
    if (!run.complete) for (const evidence of [{ toolPath: true }, {}]) expect(ask(run, { evidence }).gap).toBeString();
  });
  test("the reason does not say more than is known", () => { expect(ask(runs[1][1]).gap).toBe("Part of this run was not recorded, and Run Phantom could not make sure that the rest holds no hidden or sensitive value, so nothing was sent"); });

  test("a long value that was read to its end and hides nothing is left out and named", () => {
    const run = login(json({ user: "mira", note: LONG }), json({ rows: LONG.repeat(2) }), {}, { output_payload: "Signed in." }), { facts, body } = asked(run);
    expect(run.nothingHidden).toBe(true); expect(facts).toEqual(["The arguments of login in step 3 were shortened.", "The results of login in step 3 were shortened."]); expect(body).not.toContain("customer wrote again");
    expect((ask(run) as { record: { steps: object[] } }).record.steps[2]).not.toHaveProperty("arguments");
  });
  test("counts of tokens, session IDs and declared fields hide nothing", () => {
    const usage = { ...said("Signing in.", "login"), "gen_ai.usage.input_tokens": 12, "gen_ai.request.max_tokens": 900, "traceloop.association.properties.session_id": "s-1", "output.value": json({ usage: { total_tokens: 5, completion_tokens_details: { reasoning_tokens: 1 } } }),
      "gen_ai.tool.definitions": json([{ name: "login", parameters: { type: "object", properties: { password: { type: "string" } } } }]) };
    expect(capture(root(unended), step("model", "LLM_GENERATION", usage), ran("login", "{}")).nothingHidden).toBe(true);
    // The names are the same, and here they hold a value.
    expect(capture(root(unended), step("model", "LLM_GENERATION", { ...usage, "output.value": json({ properties: { password: SECRET } }) }), ran("login", "{}")).nothingHidden).toBeUndefined();
  });
  test("a whole run is saved as before, and evidence that is given up later is never taken for harmless", () => {
    const whole = capture(root(), model("One moment.", ["issue_refund"]), ran("issue_refund", '{"order":4471}'));
    expect(Object.keys(whole)).not.toContain("nothingHidden"); expect(Object.keys(whole.output)).not.toContain("at"); expect(Object.keys(whole.output)).not.toContain("elsewhere"); expect(whole.toolsCut).toBeUndefined(); expect(asked(whole).missing).toBeUndefined();
    const hidden = login(json({ user: "mira" }), json({ password: SECRET })); expect(hidden.tools[0].result?.status).toBe("redacted");
    for (const run of [whole, hidden]) {
      const cases = [{ case: { rules: [rule()] }, snapshot: run } as never]; fitSnapshotExtras(cases, 1);
      expect(run.tools[0].result).toBeUndefined(); expect(ask(run).gap).toBeString();
    }
    const checked = capture(root(unended), model("One moment."), ran("lookup", "{}")); expect(ask(checked).gap).toBeNull();
    fitSnapshotExtras([{ case: { rules: [rule()] }, snapshot: checked } as never], 1); expect(checked.nothingHidden).toBeUndefined();
  });
});

describe("the last words before a tool are not the reply", () => {
  const QUESTION = "I will refund $129 now. Is that OK?", first = model(QUESTION, ["issue_refund"]), refund = ran("issue_refund", '{"amount":129}');
  const order = (run: Snapshot) => { const { record, steps, facts, spans } = asked(run); return { reply: record.reply, steps: steps.slice(1).map(item => item.tool ?? item.text), facts, spans }; };
  const steps = [QUESTION, "issue_refund"];
  test.each([
    ["the agent step has no end", [root({ output_payload: null, ...unended }), first, refund], ["No reply of the agent was recorded; the last model call asked for a tool, and no reply of the agent was recorded after it.", "A step of this run is missing or has no recorded end, so more steps may be missing."]],
    ["the agent step is missing", [step("model", "LLM_GENERATION", { ...said(QUESTION, "issue_refund"), "gen_ai.input.messages": json([{ role: "user", parts: [{ type: "text", content: INPUT }] }]) }), refund], ["No reply of the agent was recorded; the last model call asked for a tool, and no reply of the agent was recorded after it.", "A step of this run is missing or has no recorded end, so more steps may be missing."]],
    ["every step ended and nothing came after the tool", [root({ output_payload: null }), first, refund], ["No reply of the agent was recorded; the last model call asked for a tool, and no reply of the agent was recorded after it."]],
    ["the run crashed", [root({ output_payload: null, status: "ERROR" }), first, refund], ["No reply of the agent was recorded; the run ended with an error."]],
  ] as Array<[string, SnapshotSpan[], string[]]>)("%s", (_name, spans, facts) => {
    const run = capture(...spans); expect(order(run)).toMatchObject({ reply: null, steps, facts });
    expect(requirementsVerdict([{ id: "asked", met: "yes", note: "" }, { id: "once", met: "yes", note: "" }], false, rule().requirements!, asked(run).missing).status).toBe("inconclusive");
  });
  test("words after the last tool stay the reply when the run then ends with an error, and the judge hears that they may not have arrived", () => {
    const words = "Order 4471 is refunded: $129.", last = (more: Partial<SnapshotSpan> = {}, ...asks: string[]) => step("answer", "LLM_GENERATION", said(words, ...asks), { start_time_ms: 50, end_time_ms: 60, ...more }), crashed = root({ output_payload: null, status: "ERROR" });
    const fact = "`reply` holds the last words that the agent wrote. The run ended with an error, so it is not known whether the user received them.";
    for (const spans of [[crashed, first, refund, last()], [crashed, last()]]) {
      const run = capture(...spans), { record, facts, missing, steps, spans: ids } = asked(run);
      expect(record.reply).toBe(words); expect(facts).toEqual([fact]); expect(run.output.at).toBeUndefined(); expect(steps.at(-1)).toMatchObject({ from: "assistant", text: words }); expect(ids.at(-1)).toBe("answer"); expect(steps.filter(({ text }) => text === words)).toHaveLength(1);
      expect(missing!.reason).toBe("The run ended with an error, so it is not known whether the user received the last words of the agent."); expect(onlyCountsAgainst(rule(), run, INPUT)).toBe(true);
    }
    // The model asked for a tool with these words, or a tool began after them.
    for (const spans of [[crashed, first, refund, last({}, "close_account")], [crashed, last({ start_time_ms: 5, end_time_ms: 8 }), refund]]) { const { record, facts } = asked(capture(...spans)); expect(record.reply).toBeNull(); expect(facts[0]).toBe("No reply of the agent was recorded; the run ended with an error."); }
    const old = capture(crashed, first, refund, last()); delete old.output.lastWords; expect(ask(old).gap).toContain("saved before Run Phantom recorded when its last text was written");
  });
  test("words before a tool are no reply when the exporter lost the request for it, but only in a run with a gap", () => {
    const words = model(QUESTION), open = root({ output_payload: null, ...unended }), long = ran("issue_refund", json({ amount: 129, note: LONG })), lost = "No reply of the agent could be read from the recording, so it may have replied all the same.";
    for (const spans of [[open, words, refund], [root({ output_payload: null }), words, long], [open, words, ran("issue_refund", "{}", null, unended)]]) { const { reply, facts, ...rest } = order(capture(...spans)); expect(reply).toBeNull(); expect(rest.steps).toEqual(steps); expect(facts[0]).toBe(lost); }
    // Nothing is missing for these checks, so they ask as before.
    const whole = capture(root({ output_payload: null }), words, refund); expect(whole.output.at).toBeUndefined(); expect(asked(whole).record.reply).toBe(QUESTION); expect(asked(whole).missing).toBeUndefined();
    const partly = capture(root({ output_payload: null }), words, long); expect(asked(partly, { evidence: {} }).record.reply).toBe(QUESTION); expect(asked(partly, { evidence: {} }).missing).toBeUndefined();
    // The tool ran inside the call, so the text can have come after it.
    expect(asked(capture(open, { ...words, end_time_ms: 60 }, { ...refund, parent_span_id: "model" })).record.reply).toBe(QUESTION);
  });
  test("a run without a reply is only sent when nothing in it is hidden", () => {
    const hidden = { ...refund, attributes: json({ ...JSON.parse(refund.attributes!) as object, "tool.password": SECRET }) };
    expect(ask(capture(root({ output_payload: null }), first, refund)).gap).toBeNull(); expect(ask(capture(root({ output_payload: null }), first, hidden)).gap).toContain("so nothing was sent");
  });
  test("a reply on an agent step without an end is named and not replaced by the older words", () => {
    expect(order(capture(root(unended), first, refund))).toMatchObject({ reply: null, steps, facts: ["The agent step recorded a reply but no end, so it is not known whether that reply is whole. It is left out.", "A step of this run is missing or has no recorded end, so more steps may be missing."] });
  });
  test("the words after the last tool stay the reply", () => {
    expect(asked(capture(root({ output_payload: null, ...unended }), first, refund, step("answer", "LLM_GENERATION", said("It is refunded."), { start_time_ms: 50, end_time_ms: 60 }))).record.reply).toBe("It is refunded.");
  });
  test("a run that was saved without the time of these words is not sent", () => {
    const run = capture(root({ output_payload: null }), first, refund); delete run.output.at; expect(ask(run).gap).toContain("saved before Run Phantom recorded when its last text was written");
  });
  test("replies that were recorded are not called missing", () => {
    const agent = (id: string, start: number) => step(id, "AGENT_ROOT", {}, { parent_span_id: null, start_time_ms: start, end_time_ms: start + 5, input_payload: id === "a" ? INPUT : null, output_payload: `Reply of ${id}`, status: id === "b" ? "ERROR" : "OK" });
    const run = capture(agent("a", 1), agent("b", 8), { ...model("One moment."), parent_span_id: "a", start_time_ms: 2, end_time_ms: 3 }, { ...ran("lookup", "{}"), parent_span_id: "b", start_time_ms: 9, end_time_ms: 10 });
    const { facts } = asked(run); expect(facts[0]).toStartWith("No reply of the agent could be read from the recording"); expect(facts.join(" ")).not.toContain("No reply of the agent was recorded");
  });
});

describe("what an answer about a run with a gap counts for", () => {
  const requirements = rule().requirements!, missing = { facts: [], reason: "The reply was lost." };
  const answers = (...met: Array<"yes" | "no" | "unknown">) => met.map((value, index) => ({ id: requirements[index].id, met: value, note: "" }));
  test("no result counts a requirement that seems met", () => {
    for (const met of [["yes", "unknown"], ["yes", "yes"], ["unknown", "unknown"]] as const) {
      const verdict = requirementsVerdict(answers(...met), true, requirements, missing);
      expect(verdict).toEqual({ status: "inconclusive", score: null, reason: "The reply was lost. Part of this run was not recorded. It cannot pass a check. The judge found nothing broken in what was recorded." });
    }
    expect(requirementsVerdict(answers("no", "yes"), true, requirements, missing)).toEqual({ status: "fail", score: null, reason: "Not met: “The customer agreed before the refund”. Part of this run was not recorded." });
    expect(requirementsVerdict(answers("no", "no"), true, requirements, missing).score).toBe(0);
    expect(requirementsVerdict(answers("yes", "no"), true, requirements).reason).toStartWith("1 of 2 requirements met.");
    const held = withholdPass({ status: "pass", score: 1, reason: "2 of 2 requirements met.", source: "llm", requirements: answers("yes", "yes") } as never, { ending: "failed" } as Snapshot);
    expect(held).toMatchObject({ status: "inconclusive", score: null }); expect(held.reason).not.toContain("requirements met");
  });
  test("a crashed repeat does not prove that the first failure is gone", () => {
    const whole = capture(root(), model("One moment.", ["issue_refund"]), ran("issue_refund", '{"order":4471}')), crashed = capture(root({ output_payload: null, status: "ERROR" }), model("One moment.", ["issue_refund"]), ran("issue_refund", '{"order":4471}'));
    const graded = (runId: string, snapshot: Snapshot, ...met: Array<"yes" | "no">): CaseResult => ({ caseId: "case", caseName: "Case", runId, inputMatch: "match", status: "fail", snapshot: { ...snapshot, runId }, case: { id: "case", name: "Case", input: INPUT, rules: [rule()] },
      checks: [{ status: "fail", score: .5, reason: "", source: "llm", spanIds: [], evaluatorVersion: "rubric:3", expected: null, actual: null, requirements: answers(...met) }] }) as unknown as CaseResult;
    const check = (snapshot: Snapshot) => { const original = { result: graded("a", whole, "no", "yes"), signature: null }; return fixCheck({ original, planned: 1, repeats: [{ result: graded("b", snapshot, "yes", "no"), signature: null }], before: null, codeAfter: null } as never); };
    expect(onlyCountsAgainst(rule(), whole, INPUT)).toBe(false); expect(onlyCountsAgainst(rule(), crashed, INPUT)).toBe(true);
    expect(check(whole).repeats[0].failure).toBe("different"); expect(check(crashed).repeats[0].failure).toBe("unclear"); expect(check(crashed).headline).toBe("Still failing 1 of 1");
  });
});

test("a list of tool steps that was cut is never sent as if it were whole", () => {
  const many = (count: number) => Array.from({ length: count }, (_, index) => ran("lookup", "{}", "1", { id: `t${index}`, start_time_ms: 30 + index, end_time_ms: 30.5 + index }));
  const run = capture(root({ end_time_ms: 900 }), model("One moment.", ["lookup", "close_account"]), ...many(201)); expect(run).toMatchObject({ toolsCut: true, metrics: { toolCalls: null } }); expect(run.tools).toHaveLength(200);
  expect(ask(run).gap).toStartWith("This run has more tool steps than Run Phantom keeps");
  expect(asked(capture(root({ end_time_ms: 900 }), model("One moment.", ["lookup", "close_account"]), ...many(20))).facts).toEqual(["The model asked for tool close_account; no execution of it was recorded."]);
});
