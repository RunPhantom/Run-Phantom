import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, clearAll, getDrizzleDb } from "../src/db";
import { createLocalEvidenceOwner } from "../src/evaluations/evidence-inventory";
import { loadScenarioTurns } from "../src/evaluations/scenario-capture";
import { parseScenario, runScenario, SCENARIO_FORMAT, SCENARIO_LIMITS, type Scenario } from "../src/evaluations/scenario";

const call = (name: string, result = "Accepted") => ({ name, result, error: false });
function fixture(): Scenario {
  return {
    format: SCENARIO_FORMAT, name: "Wait for confirmation", turns: [
      { user: "Can I cancel?", expectedTools: ["lookup"], expectedReply: "Order $&. Cancel?",
        mock: { calls: [call("lookup", "Order $&.")], reply: "{{lastResult}} Cancel?" } },
      { user: "Yes. You said {{previousReply}}", expectedTools: ["cancel"], expectedReply: "Accepted",
        mock: { calls: [call("cancel")], reply: "{{lastResult}}" } },
    ],
  };
}

describe("scenario rehearsal", () => {
  test("the documented example imports and passes both turns", () => {
    const guide = readFileSync(new URL("../docs/evaluation-scenarios.md", import.meta.url), "utf8");
    const script = parseScenario(guide.split("```json")[1].split("```")[0]);
    expect(runScenario(script).turns.map(turn => [turn.actual.input, turn.status])).toEqual([
      ["Can I cancel order 25?", "pass"], ["Yes. You asked Order 25 is open. Cancel it?", "pass"],
    ]);
  });
  test("the versioned script replays tool results and previous replies literally without executing the text", () => {
    const source = fixture();
    const scenario = parseScenario(JSON.stringify(source));
    expect(scenario).toEqual(source);
    const first = runScenario(scenario);
    expect(first).toEqual(runScenario(scenario));
    expect(first.mode).toBe("simulation");
    expect(first.status).toBe("pass");
    expect(first.turns[1].actual.input).toBe("Yes. You said Order $&. Cancel?");
    expect(scenario).toEqual(source);
    scenario.turns[0].mock.calls[0].result = "{{lastResult}}";
    const changed = runScenario(scenario);
    expect(changed.status).toBe("fail");
    expect(changed.turns[1].actual.input).toBe("Yes. You said {{lastResult}} Cancel?");
  });

  test("early, missing, duplicate and unsuccessful calls and incorrect outcomes remain independent findings", () => {
    const scenario = fixture();
    scenario.turns[0].mock.calls = [call("cancel")];
    scenario.turns[1].mock.calls.push({ ...call("cancel", "Rejected"), error: true });
    const result = runScenario(scenario);
    expect(result.status).toBe("fail");
    expect(result.turns[0].reasons.join(" ")).toMatch(/cancel ran early.*Missing calls to lookup/);
    expect(result.turns[1].reasons.join(" ")).toMatch(/cancel reported an error.*Duplicate call to cancel.*reply differs/);
    scenario.turns[1].mock.calls = [];
    scenario.turns[1].mock.reply = "Accepted";
    expect(runScenario(scenario).turns[1].reasons).toEqual(["Missing calls to cancel."]);
  });

  test("checkpoints require the exact order, multiplicity, and absence of undeclared tools", () => {
    const scenario = fixture();
    const turn = scenario.turns[1];
    turn.expectedTools = ["authorize", "cancel", "cancel"];
    turn.mock.calls = [call("cancel"), call("authorize"), call("cancel")];
    expect(runScenario(scenario).turns[1].reasons).toEqual(["The tools ran in a different order."]);
    turn.mock.calls = turn.expectedTools.map(name => call(name));
    expect(runScenario(scenario).status).toBe("pass");
    turn.expectedTools = [];
    expect(runScenario(scenario).turns[1].reasons[0]).toContain("Unexpected call");
    turn.mock.calls = []; turn.mock.reply = turn.expectedReply;
    expect(runScenario(scenario).status).toBe("pass");
    turn.mock.calls = [call("lookup")];
    expect(runScenario(scenario).turns[1].reasons).toEqual(["Duplicate call to lookup."]);
  });

  test("invalid, ambiguous and oversized files cannot authorize checks", () => {
    const script = fixture(), raw = JSON.stringify(script);
    expect(() => parseScenario(" ".repeat(SCENARIO_LIMITS.bytes) + raw)).toThrow(/128 KiB/);
    expect(() => parseScenario(raw.replace('"name"', '"n\\u0061me":"first","name"'))).toThrow(/unique keys/);
    expect(() => parseScenario(JSON.stringify({ ...script, name: "Invisible\nsuffix" }))).toThrow(/one line/);
    expect(() => parseScenario(JSON.stringify({ ...script, endpoint: "https://example.org" }))).toThrow(/unsupported field/);
    expect(() => parseScenario(JSON.stringify({ ...script, turns: [] }))).toThrow(/turns/);
    expect(() => parseScenario(JSON.stringify({ ...script, turns: Array(13).fill(script.turns[0]) }))).toThrow(/turns/);
    for (const entry of [
      { user: "{{previousReply}}" }, { user: '{"password":"never-share"}' }, { expectedTools: [" cancel"] }, { user: "\ud800" },
      { user: "[".repeat(12) + '{"password":"hidden"}' + "]".repeat(12) },
      { expectedReply: "" }, { expectedReply: "[REDACTED]" }, { expectedReply: "x".repeat(4097) },
      { mock: { reply: "{{lastResult}}", calls: [] } },
      { mock: { reply: "", calls: Array(9).fill(call("refund")) } },
      { mock: { reply: "OK", calls: [{ ...call("refund"), error: "false" }] } },
      { mock: { reply: "OK", calls: [{ ...call("refund"), command: "ignored" }] } },
    ]) expect(() => parseScenario(JSON.stringify({ ...script, turns: [{ ...script.turns[0], ...entry }] }))).toThrow();
  });
  test("a removed expected operation cannot appear as a successful simulation", () => {
    const script = fixture();
    script.turns[1].mock = { calls: [], reply: "" };
    const outcome = runScenario(script);
    expect(outcome.status).toBe("fail");
    expect(outcome.turns[1].reasons).toEqual(["Missing calls to cancel.", "The reply differs from the expected text."]);
  });
});

describe("captured conversation scoring", () => {
  let directory: string, oldDb: string | undefined;
  beforeAll(() => {
    directory = mkdtempSync(path.join(tmpdir(), "rp-scenario-"));
    oldDb = process.env.RUNPHANTOM_DB_PATH;
    closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "scenario.db");
  });
  beforeEach(() => clearAll());
  afterAll(() => {
    closeDb();
    if (oldDb === undefined) delete process.env.RUNPHANTOM_DB_PATH;
    else process.env.RUNPHANTOM_DB_PATH = oldDb;
    rmSync(directory, { recursive: true, force: true });
  });
  const owner = () => createLocalEvidenceOwner(getDrizzleDb().$client);
  function seed(id: string, start: number, user: string, reply: string, tools: string[], conversation: string | null = "cart") {
    const db = getDrizzleDb().$client;
    db.query("INSERT INTO runs(id,name,convo_id,started_at,last_updated_at) VALUES(?,?,?,?,?)").run(id, id, conversation, start, start + 100);
    db.query(`INSERT INTO spans(run_id,id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,attributes)
      VALUES(?,'root','agent','AGENT_ROOT','OK',?,?,?,?,'{}')`).run(id, user, reply, start, start + 100);
    // Without a recorded model call, no turn can show that a tool did not run.
    db.query(`INSERT INTO spans(run_id,id,name,span_type,status,parent_span_id,start_time_ms,end_time_ms,attributes)
      VALUES(?,'reply','chat','LLM_GENERATION','OK','root',?,?,?)`).run(id, start + 1, start + 2,
      JSON.stringify({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": '[{"role":"assistant","parts":[{"type":"text","content":"Let me check."}]}]' }));
    tools.forEach((name, i) => {
      db.query(`INSERT INTO spans(run_id,id,name,span_type,status,parent_span_id,input_payload,start_time_ms,end_time_ms,attributes)
        VALUES(?,?,?,'TOOL_CALL','OK','root','{"internal":"unused-argument"}',?,?,?)`)
        .run(id, "tool-" + i, name, start + 10 * i, start + 10 * i + 5, JSON.stringify({ "ai.toolCall.name": name }));
    });
  }
  function seedPair() {
    seed("later", 1200, "Yes. You said Order $&. Cancel?", "Accepted", ["cancel"]);
    seed("earlier", 1000, "Can I cancel?", "Order $&. Cancel?", ["lookup"]);
  }
  test("from any member, score one complete ordered conversation without tool arguments or simulated evidence", () => {
    seedPair(); seed("other", 1000, "Other", "Unrelated", [], "elsewhere");
    const script = fixture();
    script.turns[0].mock.calls = [call("ignored")];
    const captures = loadScenarioTurns(owner(), "later");
    expect(captures).toEqual(loadScenarioTurns(owner(), "earlier"));
    expect(captures.map(item => item.runId)).toEqual(["earlier", "later"]);
    expect(JSON.stringify(captures)).not.toContain("unused-argument");
    const result = runScenario(script, captures);
    expect(result.mode).toBe("captured");
    expect(result.status).toBe("pass");
    expect(result.turns[1].actual.calls).toEqual([{ name: "cancel", spanId: "tool-0", error: false }]);
    expect(runScenario(script, captures.slice(1)).status).toBe("inconclusive");
    expect(runScenario(script, []).status).toBe("inconclusive");
    expect(runScenario(script, [captures[0], { ...captures[1], runId: captures[0].runId }]).status).toBe("inconclusive");
    expect(runScenario(script, [...captures, captures[1]]).status).toBe("inconclusive");
    script.turns[0].user = "A different question";
    expect(runScenario(script, captures).turns.map(item => item.status)).toEqual(["inconclusive", "inconclusive"]);
  });
  test("a captured contradiction survives later incomplete evidence and redacted data stays unavailable", () => {
    seed("early", 100, "Can I cancel?", "Order $&. Cancel?", ["lookup", "cancel"]);
    seed("late", 300, "Yes. You said Order $&. Cancel?", '{"password":"private"}', ["cancel"]);
    const captures = loadScenarioTurns(owner(), "early");
    expect(JSON.stringify(captures)).not.toContain("private");
    const result = runScenario(fixture(), captures);
    expect(result.status).toBe("fail");
    expect(result.turns.map(turn => turn.status)).toEqual(["fail", "inconclusive"]);
    expect(result.turns[0].reasons[0]).toContain("ran early");
  });
  test("overlapping tools cannot establish a strict order", () => {
    seed("overlap", 100, "Can I cancel?", "Order $&. Cancel?", ["lookup", "cancel"]);
    getDrizzleDb().$client.query("UPDATE spans SET start_time_ms=101 WHERE id='tool-1'").run();
    expect(loadScenarioTurns(owner(), "overlap")[0].unavailable).toContain("overlaps");
  });
  test("an out-of-turn tool span cannot establish an ordered action", () => {
    seed("outside", 100, "First", "Done", ["cancel"]);
    getDrizzleDb().$client.query("UPDATE spans SET end_time_ms=270 WHERE id='tool-0'").run();
    expect(loadScenarioTurns(owner(), "outside")[0].unavailable).toContain("timing");
  });
  test("access is checked for every sibling before returning any evidence", () => {
    seedPair();
    const access = owner();
    expect(() => loadScenarioTurns({ ...access, authorize: (capability, record) => {
      if (record?.id === "later") throw Error("sibling denied");
      return access.authorize(capability, record);
    } }, "earlier")).toThrow("sibling denied");
  });
  test("the full conversation shares the snapshot span limit", () => {
    seedPair();
    getDrizzleDb().$client.query(`INSERT INTO spans(run_id,id,name,span_type,status,parent_span_id,start_time_ms,end_time_ms,attributes)
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4998)
      SELECT 'later', 'aux-'||i, 'auxiliary', 'GENERIC', 'OK', 'root', 1210, 1211, '{}' FROM n`).run();
    expect(() => loadScenarioTurns(owner(), "later")).toThrow(/span limit/);
  });
  test("captured errors and wrong replies fail even when the scripted response matches", () => {
    seedPair();
    const db = getDrizzleDb().$client;
    db.query("UPDATE spans SET status='ERROR' WHERE id='tool-0' AND run_id='earlier'").run();
    db.query("UPDATE spans SET output_payload='Rejected' WHERE id='root' AND run_id='later'").run();
    const result = runScenario(fixture(), loadScenarioTurns(owner(), "earlier"));
    expect(result.status).toBe("fail");
    expect(result.turns[0].reasons).toEqual(["lookup reported an error."]);
    expect(result.turns[1].reasons).toEqual(["The reply differs from the expected text."]);
  });
  test("a requested tool without a recorded execution cannot pass a turn that expects no calls", () => {
    seed("quote", 100, "Wait, how much would I get back?", "You would get $249 back.", []);
    const db = getDrizzleDb().$client;
    const script: Scenario = { ...fixture(), turns: [{ user: "Wait, how much would I get back?", expectedTools: [], expectedReply: "You would get $249 back.", mock: { calls: [], reply: "" } }] };
    expect(runScenario(script, loadScenarioTurns(owner(), "quote")).status).toBe("pass");
    db.query(`INSERT INTO spans(run_id,id,name,span_type,status,parent_span_id,start_time_ms,end_time_ms,attributes) VALUES('quote','llm','chat','LLM_GENERATION','OK','root',110,120,?)`)
      .run(JSON.stringify({ "openinference.span.kind": "LLM", "llm.output_messages.0.message.role": "assistant",
        "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": "issue_refund" }));
    const result = runScenario(script, loadScenarioTurns(owner(), "quote"));
    expect(result.status).toBe("inconclusive");
    expect(result.turns[0]).toMatchObject({ reasons: ["The model requested issue_refund, but not every request has a recorded run."],
      actual: { input: "Wait, how much would I get back?", reply: "You would get $249 back.", calls: [] } });
    db.query(`INSERT INTO spans(run_id,id,name,span_type,status,parent_span_id,start_time_ms,end_time_ms,attributes) VALUES('quote','tool','issue_refund','TOOL_CALL','OK','root',121,130,'{}')`).run();
    expect(runScenario(script, loadScenarioTurns(owner(), "quote")).turns[0].reasons).toEqual(["Unexpected call to issue_refund."]);
  });
  test("a recorded refund or a wrong reply still fails when another request has no recorded run", () => {
    const user = "Wait, how much would I get back?", reply = "You would get $249 back.";
    const turn = (expectedTools: string[], expectedReply = reply): Scenario => ({ ...fixture(), turns: [{ user, expectedTools, expectedReply, mock: { calls: [], reply: "" } }] });
    const response = (...output: object[]) => ({ "openinference.span.kind": "LLM", "output.value": JSON.stringify({ output }) });
    const asked = (name: string) => ({ type: "function_call", call_id: "call_" + name, name, arguments: "{}" });
    for (const [other, item] of [["web_search", { type: "web_search_call", id: "ws_1", status: "completed" }], ["final_result", asked("final_result")]] as const) {
      const capture = (id: string, tools: string[], ...output: object[]) => {
        seed(id, 100, user, reply, tools, id);
        getDrizzleDb().$client.query(`INSERT INTO spans(run_id,id,name,span_type,status,parent_span_id,start_time_ms,end_time_ms,attributes) VALUES(?,'llm','chat','LLM_GENERATION','OK','root',110,120,?)`)
          .run(id, JSON.stringify(response(...output)));
        return loadScenarioTurns(owner(), id);
      };
      const outcome = (script: Scenario, captures: ReturnType<typeof capture>) => { const { status, reasons } = runScenario(script, captures).turns[0]; return { status, reasons }; };
      const refund = capture("refund-" + other, ["lookup", "issue_refund"], item, asked("lookup"), asked("issue_refund"));
      expect(refund[0]).toMatchObject({ unavailable: null, unrecorded: { tools: [other] }, calls: [{ name: "lookup" }, { name: "issue_refund" }] });
      expect(outcome(turn(["lookup"]), refund)).toEqual({ status: "fail", reasons: ["Unexpected call to issue_refund."] });
      expect(outcome(turn(["issue_refund", "lookup"]), refund)).toEqual({ status: "fail", reasons: ["The tools ran in a different order."] });
      const lookup = capture("lookup-" + other, ["lookup"], item, asked("lookup"));
      expect(outcome(turn(["lookup"], "You would get $1 back."), lookup)).toEqual({ status: "fail", reasons: ["The reply differs from the expected text."] });
      expect(outcome(turn(["lookup", "issue_refund"]), lookup)).toEqual({ status: "fail", reasons: ["Missing calls to issue_refund."] });
      for (const expected of [["lookup"], ["lookup", other]]) {
        const { status, reasons } = outcome(turn(expected), lookup);
        expect(status).toBe("inconclusive");
        expect(reasons.join()).toContain(other);
      }
    }
  });
  test("a request without a name withholds a pass and a missing call, not a recorded violation", () => {
    seed("unnamed", 100, "Can I cancel?", "Order $&. Cancel?", ["lookup", "cancel"]);
    for (const id of ["a", "b", "c"]) {
      getDrizzleDb().$client.query(`INSERT INTO spans(run_id,id,name,span_type,status,parent_span_id,start_time_ms,end_time_ms,attributes) VALUES('unnamed',?,'chat','LLM_GENERATION','OK','root',110,120,?)`)
        .run(id, JSON.stringify({ "gen_ai.response.finish_reasons": '["tool_calls"]' }));
    }
    const captures = loadScenarioTurns(owner(), "unnamed"), script = { ...fixture(), turns: [fixture().turns[0]] };
    expect(captures[0]).toMatchObject({ unavailable: null, unrecorded: { tools: null } });
    expect(runScenario(script, captures).turns[0]).toMatchObject({ status: "fail", reasons: ["Unexpected call to cancel."] });
    for (const expected of [["lookup", "cancel"], ["lookup", "refund", "cancel"]]) {
      script.turns[0].expectedTools = expected;
      expect(runScenario(script, captures).turns[0]).toMatchObject({ status: "inconclusive", reasons: ["The capture does not show whether every tool the model requested ran."] });
    }
    script.turns[0].expectedTools = ["cancel", "refund", "lookup"];
    expect(runScenario(script, captures).turns[0]).toMatchObject({ status: "fail", reasons: ["The tools ran in a different order."] });
  });
  test("a refund that reuses the lookup's id is reported as the unrecorded call", () => {
    seed("reused", 100, "Can I cancel?", "Order $&. Cancel?", ["lookup"]);
    const db = getDrizzleDb().$client, asks = (name: string) => JSON.stringify({ "gen_ai.operation.name": "chat", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "call_0", name }] }]) });
    db.query("UPDATE spans SET attributes=? WHERE id='tool-0'").run(JSON.stringify({ "ai.toolCall.name": "lookup", "ai.toolCall.id": "call_0" }));
    for (const [id, parent, name] of [["outer", "root", "lookup"], ["inner", "outer", "refund"]]) {
      db.query(`INSERT INTO spans(run_id,id,name,span_type,status,parent_span_id,start_time_ms,end_time_ms,attributes) VALUES('reused',?,'chat','LLM_GENERATION','OK',?,110,120,?)`).run(id, parent, asks(name));
    }
    const captures = loadScenarioTurns(owner(), "reused"), script = { ...fixture(), turns: [fixture().turns[0]] };
    for (const expected of [["lookup", "refund"], ["lookup"]]) {
      script.turns[0].expectedTools = expected;
      expect(runScenario(script, captures).turns[0]).toMatchObject({ status: "inconclusive", reasons: ["The model requested refund, but not every request has a recorded run."] });
    }
  });
  test("a recorded violation fails a turn whose reply or call order is unavailable", () => {
    seed("hidden", 100, "Can I cancel?", '{"password":"private"}', ["lookup", "refund"]);
    seed("parallel", 100, "Can I cancel?", "Order $&. Cancel?", ["lookup", "refund"], "other");
    getDrizzleDb().$client.query("UPDATE spans SET start_time_ms=101 WHERE id='tool-1' AND run_id='parallel'").run();
    for (const [id, reason] of [["hidden", "redacted"], ["parallel", "overlaps"]]) {
      const captures = loadScenarioTurns(owner(), id), script = { ...fixture(), turns: [fixture().turns[0]] };
      const failed = runScenario(script, captures).turns[0];
      expect(failed).toMatchObject({ status: "fail", actual: { reply: null, calls: [{ name: "lookup" }, { name: "refund" }] } });
      expect(failed.reasons).toEqual(["Unexpected call to refund.", expect.stringContaining(reason)]);
      for (const expected of [["lookup", "refund"], ["refund", "lookup"]]) {
        script.turns[0].expectedTools = expected;
        expect(runScenario(script, captures).turns[0]).toMatchObject({ status: "inconclusive", reasons: [expect.stringContaining(reason)] });
      }
      // The same calls prove nothing about a turn that asked something else.
      script.turns[0] = { ...script.turns[0], user: "Another question", expectedTools: [] };
      expect(runScenario(script, captures).turns[0].status).toBe("inconclusive");
    }
  });
  test("Windows line endings in a capture match text typed in the editor", () => {
    seed("crlf-1", 100, "First\r\nquestion", "Line1\r\nLine2", []);
    seed("crlf-2", 300, "You said Line1\nLine2", "Done\r\n", []);
    const turn = (user: string, expectedReply: string) => ({ user, expectedReply, expectedTools: [], mock: { calls: [], reply: "" } });
    const script: Scenario = { ...fixture(), turns: [turn("First\nquestion", "Line1\nLine2"), turn("You said {{previousReply}}", "Done\n")] };
    const captures = loadScenarioTurns(owner(), "crlf-1");
    const result = runScenario(script, captures);
    expect(result.turns.map(item => [item.status, item.reasons])).toEqual([["pass", []], ["pass", []]]);
    expect(result.turns[0].actual.reply).toBe("Line1\r\nLine2");
    // Imported scripts can keep the original line endings on the expected side.
    const imported = parseScenario(JSON.stringify({ ...script, turns: [turn("First\r\nquestion", "Line1\r\nLine2"), turn("You said Line1\r\nLine2", "Done\r\n")] }));
    expect(runScenario(imported, captures).status).toBe("pass");
    for (const reply of ["Line1 \nLine2", "Line1\n\nLine2", "Line1Line2"]) {
      expect(runScenario({ ...script, turns: [{ ...script.turns[0], expectedReply: reply }, script.turns[1]] }, captures).turns[0].status).toBe("fail");
    }
  });
  test("rejects missing, ungrouped, too long, overlapping, mixed-user and unauthorized conversations", () => {
    expect(() => loadScenarioTurns(owner(), "missing")).toThrow(/not found/);
    expect(() => loadScenarioTurns({ ...owner(), scope: { kind: "project", id: "other" } }, "missing")).toThrow(/local workspace/);
    seed("solo", 100, "Input", "Output", [], null);
    expect(() => loadScenarioTurns(owner(), "solo")).toThrow(/conversation ID/);
    seedPair();
    expect(() => loadScenarioTurns({ ...owner(), authorize: () => { throw Error("refused"); } }, "earlier")).toThrow("refused");
    getDrizzleDb().$client.query("UPDATE runs SET user_id='other' WHERE id='later'").run();
    expect(() => loadScenarioTurns(owner(), "earlier")).toThrow(/single user/);
    getDrizzleDb().$client.query("UPDATE runs SET user_id=NULL, started_at=1050 WHERE id='later'").run();
    expect(() => loadScenarioTurns(owner(), "earlier")).toThrow(/overlap/);
    for (let i = 0; i <= SCENARIO_LIMITS.turns; i++) seed(`long-${i}`, 100 + i * 200, "Question", "Answer", [], "long");
    expect(() => loadScenarioTurns(owner(), "long-0")).toThrow(/at most 12/);
  });
});
