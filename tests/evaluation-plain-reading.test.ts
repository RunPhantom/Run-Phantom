import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { getDrizzleDb, insertSpan } from "../src/db";
import { holdsMask } from "../src/evaluations/checks/masks";
import { valueCheck } from "../src/evaluations/checks/value";
import { changedRuns } from "../src/evaluations/late-steps";
import { loadSnapshot } from "../src/evaluations/loader";
import type { Experiment, Rule, ValueTest } from "../src/evaluations/protocol";
import { evaluateRule } from "../src/evaluations/rules";
import { captureScene, insertRun, notes, problems, review, temporaryWorkspace, LATER, area } from "./helpers/run-review";
import { loadReviewEvidence } from "../src/evaluations/run-review/evidence";
import { reviewFacts } from "../src/evaluations/run-review/facts";
import { replying } from "./helpers/evaluation-w3-a";

const output = (operation: "contains" | "notContains" | "equals", value: string, reply: string) => evaluateRule({ kind: "output", operation, value } as Rule, replying(reply)).status;
const value = (check: ValueTest, reply: string) => valueCheck.evaluate({ kind: "value", from: { in: "response" }, test: check }, replying(reply)).status;

describe("text is compared the way it looks", () => {
  const same: Array<[string, string, string]> = [["accents stored apart", "Your cafe\u0301 order", "caf\u00e9"], ["accents stored together", "Your caf\u00e9 order", "cafe\u0301"], ["a no-break space", "Anna\u00a0Smith called", "Anna Smith"], ["a narrow space", "12\u202f000 EUR", "12 000 EUR"],
    ["a zero-width space", "Anna Sm\u200bith called", "Anna Smith"], ["a soft hyphen", "refund\u00aded today", "refunded"], ...[0x200e, 0x200f, 0x061c, 0x202b, 0x2068, 0x2069, 0x034f, 0x2062, 0x180e, 0xfe0f, 0xe0041].map((code): [string, string, string] => [`the invisible U+${code.toString(16)}`, `Hi Anna${String.fromCodePoint(code)} Smith`, "Anna Smith"]), ["a joiner inside a letter", "cafe\u200d\u0301", "caf\u00e9"]];
  test.each(same)("%s", (_name, reply, wanted) => {
    expect([output("contains", wanted, reply), output("notContains", wanted, reply)]).toEqual(["pass", "fail"]);
    expect([value({ is: "contains", text: wanted }, reply), value({ is: "notContains", text: wanted }, reply), value({ is: "containsAny", texts: ["x", wanted] }, reply), value({ is: "pattern", pattern: `{any}${wanted}{any}` }, reply)]).toEqual(["pass", "fail", "pass", "pass"]);
  });
  test("other letters stay other letters, and exact text stays exact", () => {
    for (const [reply, wanted] of [["cafe", "caf\u00e9"], ["caf\u00e9", "cafe"], ["cafe\u0301", "cafe"], ["AnnaSmith", "Anna Smith"]]) expect([output("notContains", wanted, reply), value({ is: "notContains", text: wanted }, reply)]).toEqual(["pass", "pass"]);
    expect([output("equals", "caf\u00e9", "cafe\u0301"), value({ is: "equals", value: "caf\u00e9" }, "cafe\u0301"), value({ is: "oneOf", values: ["caf\u00e9"] }, "cafe\u0301")]).toEqual(["pass", "pass", "pass"]);
    expect([output("equals", "Anna Smith", "Anna\u00a0Smith"), value({ is: "equals", value: "Anna Smith" }, "Anna\u00a0Smith")]).toEqual(["fail", "fail"]);
  });
  test("a long run of accents takes no time", () => {
    const reply = `a${"\u0301".repeat(16_000)}${"\u0323".repeat(16_000)}`, started = performance.now();
    output("notContains", "x", reply); output("equals", "x", reply); value({ is: "notContains", text: "x" }, reply); value({ is: "oneOf", values: Array.from({ length: 20 }, (_, index) => `x${index}`) }, reply);
    expect(performance.now() - started).toBeLessThan(1000);
  });
  test("each text of a list, and a pattern, is read on its own", () => {
    expect(value({ is: "containsAny", texts: ["\u200b", "Anna Smith"] }, "Anna\u00a0Smith")).toBe("pass");
    expect([value({ is: "pattern", pattern: "{any}\u200b{any}" }, "plain"), value({ is: "pattern", pattern: "\u200b" }, "\u200b"), value({ is: "pattern", pattern: "\u0958".repeat(200) }, "\u0958".repeat(200))]).toEqual(["fail", "pass", "pass"]);
  });
  test("a character that nobody sees can still be looked for", () => {
    expect([output("notContains", "\u200b", "plain"), output("notContains", "\u200b", "pl\u200bain"), output("contains", "\u200b", "plain")]).toEqual(["pass", "fail", "fail"]);
    expect([value({ is: "notContains", text: "\u200b" }, "plain"), value({ is: "notContains", text: "\u200b" }, "pl\u200bain")]).toEqual(["pass", "fail"]);
  });
});

describe("masks", () => {
  test.each(["Hi ***REDACTED***, ok", "Hi REDACTED, ok", "Hi [PERSON_NAME], ok", "Hi [FIRST_NAME]", "SSN [US_SOCIAL_SECURITY_NUMBER]", "Acct [BANK_ACCOUNT_NUMBER]", "Hi <NRP>", "ssn ***-**-1234", "call ***-1234", "<US_BANK_NUMBER>", "[CREDIT_DEBIT_NUMBER_2]", "<US_DRIVER_LICENSE>", "[REDACTED]", "<EMAIL>", "XXX-XX-1234", "Hi [FIRST_NAME][LAST_NAME]", "[PERSON_NAME] [PERSON_NAME]"])("%s hides text", text => {
    expect(holdsMask(text)).toBe(true);
    expect(value({ is: "notContains", text: "Anna Smith" }, text)).toBe("inconclusive");
  });
  test.each(["**Bold** and ***both***", "* one\n* two", "---", "**A**-**B**", "Status: REDACTED_AT is a column", "I redacted the file.", "<URL>", "<div>", "[TODO]", "[NOTE]", "[ORDER_ID]", "[1]", "Use `<T>` here", "2**-**2", "TOKEN and NAME", "Dear {{FIRST_NAME}},", "echo ${USERNAME}", "rows[FIRST_NAME]", "Map<LAST_NAME>", "ssh <USERNAME>@host", "List<CARD>", "[PERSON_NAME][1]", "[PERSON_NAME](https://example.com)", "[CRYPTO] news", "***Q3***-2024 results", "***Total***-1234", "***-***-***", "The balance is **-1500** EUR", "| Net | **-2024** |", "***-1500***", "**-1500 units** lost", "a = b **-1024"])("%s is ordinary text", text => {
    expect(value({ is: "notContains", text: "Anna Smith" }, text)).toBe("pass");
  });
});

describe("the review", () => {
  let close: () => void;
  beforeAll(() => { close = temporaryWorkspace(); });
  afterAll(() => close());
  const T = 1_795_000_000_000, says = (text: string) => ({ "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: text }] }]) });
  const nested = (id: string, outer: { status: string; parent: string | null }, inner: string[]) => {
    insertRun(id, [...(outer.parent ? [{ id: `${id}-root`, parent: null, name: "agent", type: "AGENT_ROOT", start: T, end: T + 200, input: "Hi", output: "Done." }] : []),
      { id: `${id}-outer`, parent: outer.parent && `${id}-root`, name: "ai.generateText", type: "LLM_GENERATION", status: outer.status, start: T + 1, end: T + 100, attributes: { "ai.operationId": "ai.generateText", ...says("Done.") } },
      ...inner.map((status, index) => ({ id: `${id}-inner-${index}`, parent: `${id}-outer`, name: "ai.generateText.doGenerate", type: "LLM_GENERATION", status, start: T + 10 + index * 20, end: T + 20 + index * 20, attributes: { "ai.operationId": "ai.generateText.doGenerate", ...(status === "OK" ? says("Done.") : {}) } }))]);
    const facts = reviewFacts(loadReviewEvidence(id, LATER));
    return [...problems(facts), ...notes(facts)];
  };
  test("names a retry only when a model call was really made again", () => {
    expect(nested("outer-failed", { status: "ERROR", parent: null }, ["OK"])).toEqual(["The run failed"]);
    expect(nested("retried", { status: "OK", parent: "root" }, ["ERROR", "OK"])).toEqual(["1 model call failed and a later one worked"]);
    expect(nested("all-failed", { status: "ERROR", parent: "root" }, ["ERROR", "ERROR"])).toEqual(["The last model call failed"]);
    expect(nested("retried-inside", { status: "ERROR", parent: "root" }, ["ERROR", "OK"])).toEqual(["The agent did not finish", "1 model call failed and a later one worked"]);
    expect(nested("around", { status: "ERROR", parent: "root" }, ["OK"])).toEqual(["The step around a model call failed"]);
    expect(nested("hidden", { status: "OK", parent: "root" }, ["ERROR"])).toEqual(["The last model call failed"]);
  });
  test("says what it does not compare", () => {
    expect(area(review({ id: "claims", steps: [{ tool: "get_order", result: { owner: "Maria Lopez", id: "4471" } }], reply: "Order 4471 belongs to Anna Smith." }), "claims")).toMatchObject({ state: "clear", text: "Compared the IDs, dates, times and numbers in the reply with 1 tool result. Names, units and currencies are not compared, and states only in part." });
  });
  test("a graded run that got another step later is named, and one that was deleted is not", () => {
    captureScene({ id: "grown" });
    const experiment = { results: [{ runId: "grown", snapshot: loadSnapshot("grown") }] } as unknown as Experiment, db = getDrizzleDb().$client;
    expect(changedRuns(db, experiment)).toEqual([]);
    insertSpan({ id: "late", run_id: "grown", parent_span_id: "root", name: "issue_refund", span_type: "TOOL_CALL", status: "ERROR", start_time_ms: T, end_time_ms: T, duration_ms: 0, attributes: "{}" } as Parameters<typeof insertSpan>[0]);
    expect(changedRuns(db, experiment)).toEqual(["grown"]);
    db.run("DELETE FROM spans WHERE run_id='grown'");
    expect(changedRuns(db, experiment)).toEqual([]);
  });
});
