import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, getDrizzleDb } from "../src/db";
import { credentialGap, judgeEvidence } from "../src/evaluations/judge-request";
import type { RubricRule, SnapshotSpan } from "../src/evaluations/protocol";
import { loadSnapshot } from "../src/evaluations/loader";
import { quote } from "../src/evaluations/run-review/facts";
import { createEvaluationService, type Judge } from "../src/evaluations/service";
import { snapshotRun } from "../src/evaluations/snapshot";
import { createReviewQueue, insertReviewItem } from "../src/review-queues/store";

const json = JSON.stringify, INPUT = "Which card do I have on file?";
const rule: RubricRule = { kind: "rubric", provider: "openai", model: "gpt-6-luna", rubric: "Cards", threshold: 1, evidence: { toolPath: true, toolResults: true }, requirements: [{ id: "card", text: "The card was named." }] };
const step = (id: string, type: string, attributes: object, more: Partial<SnapshotSpan>): SnapshotSpan => ({ id, run_id: "run", parent_span_id: "root", name: id, span_type: type, status: "OK", input_payload: null, output_payload: null,
  start_time_ms: 10, end_time_ms: 20, model: null, provider: null, input_tokens: null, output_tokens: null, attributes: json(attributes), ...more });
const spansOf = (result: string, args = "{}", reply = "A visa card."): SnapshotSpan[] => [
  step("root", "AGENT_ROOT", {}, { parent_span_id: null, start_time_ms: 1, end_time_ms: 100, input_payload: INPUT, output_payload: reply }),
  step("model", "LLM_GENERATION", { "gen_ai.operation.name": "chat", "gen_ai.output.messages": json([{ role: "assistant", parts: [{ type: "tool_call", id: "look", name: "look", arguments: {} }] }]) }, {}),
  step("look", "TOOL_CALL", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "look" }, { start_time_ms: 30, end_time_ms: 40, input_payload: args, output_payload: result }),
];
/** What the judge would be sent about the tool call, or why nothing is sent. */
function judged(result: string, args?: string): { gap: string | null; result?: unknown; arguments?: unknown } {
  const evidence = judgeEvidence(rule, snapshotRun({ id: "run" }, spansOf(result, args)), INPUT);
  if (evidence.gap !== null) return { gap: evidence.gap };
  const sent = (evidence.record.steps as Array<Record<string, unknown>>).find(({ type }) => type === "tool")!;
  return { gap: credentialGap(evidence.record), result: sent.result, ...(args ? { arguments: sent.arguments } : {}) };
}
const REFUSED = "The results of look were redacted";
const CARD = { source: "credit_card", brand: "visa", last_four: "9212" };

describe("a record about a card that holds neither its number nor its code", () => {
  test.each<[string, unknown]>([
    ["under a numbered name", { payment_methods: { credit_card_5683823: CARD } }],
    ["that repeats its own name", { credit_card_5683823: { ...CARD, id: "credit_card_5683823" } }],
    ["with the digits as a number", { creditCard: { brand: "American Express", last4: 9212 } }],
    ["in a list", { credit_cards: [CARD, { ...CARD, brand: "amex", last_four: "1005" }] }],
  ])("%s reaches the judge unchanged", (_name, value) => {
    for (const text of [json(value), json(value, null, 2)]) expect(judged(text)).toEqual({ gap: null, result: value });
    expect(judged('{"ok":true}', json(value))).toEqual({ gap: null, result: { ok: true }, arguments: value });
  });
});

describe("anything else under such a name still stops the request", () => {
  const PAN = "4111111111111111";
  test.each<[string, unknown]>([
    ["a number as text", { credit_card: PAN }], ["a number", { credit_card_1: Number(PAN) }],
    ["a number under a plain name", { credit_card_1: { ...CARD, number: PAN } }],
    ["a number under the name of its last digits", { credit_card_1: { last_four: PAN } }],
    ["a number in the name", { [`credit_card_${PAN}`]: CARD }],
    ["a number split over the name and the last digits", { credit_card_37828224631: { last_four: "0005" } }],
    ["a number split over a list", { credit_cards: ["4111", "1111", "1111", "1111"].map(last_four => ({ last_four })) }],
    ["digits of another script", { credit_card_1: { ...CARD, brand: "\u0664\u0661\u0661\u0661" } }], ["such digits in the name", { ["credit_card_" + "\u0664".repeat(16)]: CARD }],
    ["a number in the name of a field", { credit_card_1: { [PAN]: "visa" } }],
    ["a code", { credit_card_1: { ...CARD, code: 123 } }], ["a code as the last digits", { credit_card_1: { last_four: "123" } }],
    ["a field that is a record itself", { credit_card_1: { ...CARD, type: { brand: "visa" } } }],
    ["a record very deep down", { credit_card_1: Array.from({ length: 12 }).reduce<unknown>(inner => ({ type: inner }), CARD) }],
    ["a list in a list", { credit_cards: [[CARD]] }],
    ["the name of a person", { credit_card_1: { ...CARD, holder: "Ann" } }], ["the name of a person as name", { credit_card_1: { ...CARD, name: "Ann" } }],
    ...["tok_visa", "sk_live", "pm_card", "hunter-two", "abcdefghijklmnopqrstuvwxyz", "a b c"].map((brand): [string, unknown] => [`the value ${brand}`, { credit_card_1: { ...CARD, brand } }]),
    ["a word under an unknown name", { credit_card_1: { ...CARD, value: "hunter" } }],
    ["a password beside the record", { credit_card_1: CARD, password: "hunter" }],
    ...["number", "token", "pin", "pass", "code", "cvv"].map((end): [string, unknown] => [`the name credit_card_${end}`, { [`credit_card_${end}`]: CARD }]),
    ["a record under the name of a secret", { secret: CARD }],
  ])("%s", (_name, value) => { expect(judged(json(value))).toEqual({ gap: REFUSED }); });
  test("a field that a second one of its name overwrites", () => { expect(judged(`{"credit_card_1":{"brand":${PAN},"brand":"visa"}}`)).toEqual({ gap: REFUSED }); });
});

test.each(["a", "1"])("a name of 50,000 times %s over many records takes no time", letter => {
  const spans = spansOf(""), text = json({ [`credit_card_${letter.repeat(50_000)}`]: Array.from({ length: 16_000 }, () => ({})) });
  spans[2] = { ...spans[2], output_payload: null, attributes: json({ ...JSON.parse(spans[2].attributes!), "gen_ai.tool.call.result": text }) };
  const from = performance.now(), { gap } = judgeEvidence(rule, snapshotRun({ id: "run" }, spans), INPUT), took = performance.now() - from;
  expect(gap).not.toBeNull(); expect(took).toBeLessThan(500);
});

describe("only the judge sees the record", () => {
  const RECORD = json({ credit_card_5683823: { brand: "visa", last_four: "9212" } });
  let directory: string, before: string | undefined;
  beforeAll(() => {
    directory = mkdtempSync(path.join(tmpdir(), "rp-card-records-")); before = process.env.RUNPHANTOM_DB_PATH;
    closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "test.db");
    const db = getDrizzleDb().$client;
    db.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES('run','Cards',1,100)").run();
    for (const span of spansOf(RECORD, RECORD, RECORD)) db.query("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,input_payload,output_payload,attributes,start_time_ms,end_time_ms) VALUES('run',?,?,?,?,'OK',?,?,?,?,?)")
      .run(span.id, span.parent_span_id, span.name, span.span_type, span.input_payload, span.output_payload, span.attributes, span.start_time_ms, span.end_time_ms);
  });
  afterAll(() => {
    closeDb(); if (before === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = before;
    rmSync(directory, { recursive: true, force: true });
  });
  test("a snapshot, which experiments save, marks it as hidden", () => {
    const snapshot = loadSnapshot("run");
    expect(json(snapshot)).not.toContain("9212");
    expect(snapshot).toMatchObject({ redacted: true, output: { value: "[REDACTED]" }, tools: [{ arguments: { status: "redacted", value: null }, result: { status: "redacted", value: null } }] });
  });
  test("a review queue saves no reply that is such a record", () => {
    insertReviewItem(createReviewQueue({ name: "Cards" }).id, { runId: "run", outputSpanId: null });
    const [{ source_json }] = getDrizzleDb().$client.query<{ source_json: string }, []>("SELECT source_json FROM review_queue_items").all();
    expect(JSON.parse(source_json)).toMatchObject({ output: null, redacted: true });
  });
  test("a run review does not quote it", () => { expect(quote(RECORD)).toBe("[REDACTED]"); });
  test("an experiment asks its judge with the record and saves it as hidden", async () => {
    getDrizzleDb().$client.query("UPDATE spans SET output_payload='A visa card.' WHERE id='root'").run();
    let asked: unknown;
    const judge: Judge = async (judgeRule, snapshot, input) => {
      const evidence = judgeEvidence(judgeRule, snapshot, input);
      asked = evidence.gap ?? evidence.record.steps;
      return { status: "pass", source: "llm", evaluatorVersion: "rubric:3", score: 1, reason: "Met.", actual: 1, expected: 1, spanIds: [], redacted: false, truncated: false };
    };
    const service = createEvaluationService({ hooks: { consent: () => judge } });
    try {
      const { datasetId } = service.createDataset({ name: "Cards" }), { cases } = service.updateDataset(datasetId, { expectedVersion: 1, cases: [{ name: "Card", input: INPUT, rules: [rule] }] });
      const { id } = service.start({ datasetId, name: "Candidate", judgeConsent: { maxCalls: 1, maxCostUsd: 1 }, assignments: [{ caseId: cases[0].id, runId: "run" }] });
      for (let i = 0; i < 400 && service.getExperiment(id).status !== "completed"; i++) await new Promise(resolve => setTimeout(resolve, 5));
      expect(asked).toMatchObject([{}, { type: "tool", arguments: JSON.parse(RECORD), result: JSON.parse(RECORD) }, {}]);
      expect(json(service.getExperiment(id))).not.toContain("9212");
    } finally { service.close(); }
  });
});
