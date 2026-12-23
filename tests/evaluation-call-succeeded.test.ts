import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkSentence, caseNameFor, readCheck } from "../app/src/components/evaluations/check-text";
import { callsCheck } from "../src/evaluations/checks/calls";
import type { CallExpectation, CallsRule, Rule, Snapshot, ToolResultEvidence } from "../src/evaluations/protocol";
import { clearAll, closeDb, getDrizzleDb } from "../src/db";
import { loadSnapshot } from "../src/evaluations/loader";
import { evaluateRule } from "../src/evaluations/rules";
import { fitSnapshotExtras } from "../src/evaluations/snapshot-extras";
import { suggestChecks } from "../src/evaluations/suggest-checks";
import { parseRule } from "../src/evaluations/validation";
import { EvaluationError } from "../src/evaluations/validation-primitives";
import { parseOtlpRequest } from "../src/parse";
import { jsonResult, lostArguments, lostResult, runWith, textResult, toolCall } from "./helpers/evaluation-w3-a";

const args = { orderId: "4471", amountUsd: 129 };
const refund = (result?: ToolResultEvidence, changes: object = {}) => toolCall("issue_refund", args, { ...(result ? { result } : {}), ...changes });
const worked = refund(jsonResult({ status: "ok", refundId: "rf_1" })), broke = refund(jsonResult({ error: "Ledger timeout" }), { error: true });
const run = (...calls: Parameters<typeof runWith>[0] & object) => { const snapshot = runWith(calls); snapshot.metrics.errorSpans = calls.filter(call => call.error).length; return snapshot; };
const mustWork: CallExpectation = { name: "issue_refund", succeeded: true };
const rule = (calls: CallExpectation[] = [mustWork], options: Partial<CallsRule> = {}): CallsRule => ({ kind: "calls", order: "any", extra: "allow", calls, ...options });
const check = (snapshot: Snapshot, given: Rule = rule()) => { const { status, reason, spanIds } = evaluateRule(given, snapshot); return { status, reason, spanIds }; };

describe("a call that has to work", () => {
  test("a refund that ended in an error does not count, although it was called", () => {
    expect(evaluateRule({ kind: "tools", operation: "required", names: ["issue_refund"] }, run(broke)).status).toBe("pass");
    expect(evaluateRule(rule([{ name: "issue_refund" }]), run(broke)).status).toBe("pass");
    expect(check(run(broke))).toEqual({ status: "fail", reason: "issue_refund call 1 ended in an error.", spanIds: ["span-1"] });
  });
  test("a short no in the field that states the success is no success", () => {
    for (const no of ["N", "n", "no", "false", 0, false]) expect(check(run(refund(jsonResult({ success: no })))).status).not.toBe("pass");
    for (const yes of ["Y", "yes", "true", 1, true]) expect(check(run(refund(jsonResult({ success: yes })))).status).toBe("pass");
  });
  test("a result that reports a failure does not count, although the step looks healthy", () => {
    for (const result of [jsonResult({ success: false, error: "Ledger timeout" }), jsonResult({ isError: true, content: [{ type: "text", text: "Ledger timeout" }] }), jsonResult([{ type: "text", text: "Error: ledger timeout" }]), textResult("Error: ledger timeout")]) {
      expect(evaluateRule({ kind: "errors", max: 0 }, run(refund(result))).status).toBe("pass");
      expect(check(run(refund(result)))).toEqual({ status: "fail", reason: "issue_refund call 1 returned an error.", spanIds: ["span-1"] });
    }
  });
  test("a retry that worked is enough, and a path without other calls still counts both", () => {
    expect(check(run(broke, worked))).toEqual({ status: "pass", reason: "The run used the expected tool path of 1 call. No failure was recorded for the call that must work.", spanIds: ["span-2"] });
    expect(check(run(broke, worked), rule(undefined, { order: "same" })).status).toBe("pass");
    expect(check(run(broke, worked), rule(undefined, { extra: "forbid" }))).toMatchObject({ status: "fail", reason: "issue_refund was called 2 times. Expected 1." });
    expect(check(run(broke, broke, broke)).reason).toBe("issue_refund was called 3 times, and no call worked.");
  });
  test("the reason never repeats what the tool returned", () => {
    expect(JSON.stringify(evaluateRule(rule(), run(refund(jsonResult({ success: false, error: "Card of Ada Lovelace declined" })))))).not.toContain("Ada");
  });
  test("a tool that was never called is still named as such", () => {
    expect(check(run(toolCall("lookup_order"))).reason).toBe("issue_refund was never called.");
  });
});

test("each result is read as often, however many steps may describe one call", () => {
  const readsPerStep = (steps: number) => {
    let reads = 0;
    const calls = Array.from({ length: steps }, () => refund(jsonResult(Object.defineProperty({}, "status", { enumerable: true, get: () => { reads++; return "ok"; } }))));
    const snapshot = run(...calls);
    for (const tool of snapshot.tools.slice(1)) tool.sameCallAs = snapshot.tools[0].spanId;
    expect(check(snapshot).status).toBe("pass");
    return reads / steps;
  };
  const few = readsPerStep(12);
  expect(few).toBeGreaterThan(0);
  expect(readsPerStep(48)).toBe(few);
});

describe("evidence that is not enough", () => {
  test("with a tool step missing, only a recorded call that fits no expected one decides", () => {
    const strict = (...calls: CallExpectation[]) => rule(calls, { extra: "forbid" }), partly = (...calls: Parameters<typeof run>) => ({ ...run(...calls), toolsComplete: false });
    for (const call of [broke, worked, refund()]) expect(check(partly(call), strict(mustWork)).status).toBe("inconclusive");
    const other: CallExpectation = { ...mustWork, args: { match: "partial", value: { amountUsd: 5 } } };
    for (const call of [broke, worked]) expect(check(partly(call), strict(other))).toMatchObject({ status: "fail", spanIds: ["span-1"] });
  });
  test("a result that cannot be read never passes", () => {
    for (const status of ["missing", "withheld", "redacted", "truncated", "invalid", "incomplete", "shed"] as const) {
      const outcome = check(run(refund(lostResult(status))));
      expect(outcome.status).toBe("inconclusive");
      expect(outcome.reason).toMatch(/^The results of issue_refund call 1 .+, so it is not known whether it worked\.$/);
    }
    expect(check(run(refund())).status).toBe("inconclusive");
  });
  test("a masked answer and an answer that only reads like an error are left open", () => {
    expect(check(run(refund(jsonResult({ status: "[REDACTED]" })))).status).toBe("inconclusive");
    expect(check(run(refund(jsonResult({ status: "***** " })))).status).toBe("inconclusive");
    const read = toolCall("search_docs", {}, { result: textResult("Failed: what this message means") });
    expect(check(run(read), rule([{ name: "search_docs", succeeded: true }]))).toEqual({ status: "inconclusive", reason: "The result of search_docs call 1 may report a failure, so it is not known whether it worked.", spanIds: ["span-1"] });
  });
  test("a tool that did only part of its work is left open", () => {
    expect(check(run(refund(jsonResult({ failed: 2, succeeded: 3 })))).status).toBe("inconclusive");
  });
  test("an unclear step status is no success", () => {
    const unclear = runWith([worked]); unclear.metrics.errorSpans = null;
    expect(check(unclear)).toMatchObject({ status: "inconclusive", reason: "The trace does not say clearly which steps failed, so it is not known whether issue_refund call 1 worked." });
    const failed = runWith([broke]); failed.metrics.errorSpans = null;
    expect(check(failed).status).toBe("fail");
  });
  test("a readable success decides beside a call whose result was lost", () => {
    for (const order of ["any", "same"] as const) expect(check(run(refund(lostResult("missing")), worked), rule(undefined, { order }))).toMatchObject({ status: "pass", spanIds: ["span-2"] });
    expect(check(run(broke, refund(lostResult("missing")))).status).toBe("inconclusive");
  });
  test("lost arguments cannot save a call that failed", () => {
    const strict = rule([{ ...mustWork, args: { match: "exact", value: args } }]);
    expect(check(run({ ...broke, arguments: lostArguments("redacted") }), strict)).toMatchObject({ status: "fail", reason: "issue_refund call 1 ended in an error." });
    expect(check(run({ ...worked, arguments: lostArguments("redacted") }), strict).status).toBe("inconclusive");
    expect(check(run(worked), strict).status).toBe("pass");
  });
});

describe("in order", () => {
  const lookup = toolCall("lookup_order", {}, { result: jsonResult({ status: "delivered" }) });
  test("only the calls that must work are asked for their result", () => {
    const path = rule([{ name: "lookup_order" }, mustWork], { order: "same", extra: "forbid" });
    expect(check(run({ ...lookup, error: true }, worked), path).status).toBe("pass");
    expect(check(run(lookup, broke), path)).toEqual({ status: "fail", reason: "issue_refund call 1 ended in an error.", spanIds: ["span-2"] });
  });
  test("a success that came too early does not count", () => {
    expect(check(run(worked, lookup, broke), rule([{ name: "lookup_order" }, mustWork], { order: "same" }))).toMatchObject({ status: "fail", reason: "No call to issue_refund worked after lookup_order." });
  });
});

describe("saving and showing it", () => {
  test("only true is accepted, and a path without it is saved as before", () => {
    expect(callsCheck.parse({ ...rule() })).toEqual(rule());
    expect(callsCheck.parse({ ...rule([{ name: "issue_refund" }]) }).calls).toEqual([{ name: "issue_refund" }]);
    for (const succeeded of [false, null, "yes", 1]) expect(() => parseRule({ ...rule(), calls: [{ name: "issue_refund", succeeded }] })).toThrow(EvaluationError);
  });
  test("the sentence, the label and the case name say it", () => {
    expect(checkSentence(rule())).toBe("Calls issue_refund without an error");
    expect(checkSentence(rule([{ name: "lookup_order" }, mustWork], { order: "same" }))).toBe("Calls lookup_order, then issue_refund (must work)");
    expect(callsCheck.label(rule())).toContain("issue_refund (must work)");
    expect(caseNameFor(rule())).toBe("issue_refund works");
    expect(readCheck(rule())).toEqual({ ok: true, rule: rule() });
  });
  test("a run whose tool failed suggests it, chosen only when no other check would see the failure", () => {
    const suggestion = (snapshot: Snapshot) => suggestChecks(snapshot).find(item => item.rule.kind === "calls");
    expect(suggestion(run(broke))).toEqual({ rule: rule(), selected: false, why: "issue_refund failed. This allows a retry that works." });
    expect(suggestion(run(refund(jsonResult({ success: false }))))).toEqual({ rule: rule(), selected: true, why: "issue_refund returned an error, although its step did not fail." });
    expect(suggestion(run(worked))).toBeUndefined();
  });
  test("an experiment that has to give up evidence keeps the results that this check reads", () => {
    const item = (given: Rule) => ({ case: { id: "a", name: "a", input: "x", sourceRunId: null, rules: [given] }, snapshot: run(refund(jsonResult({ status: "ok", note: "x".repeat(500) }))) });
    const reads = item(rule()), other = item(rule([{ name: "issue_refund" }])), size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
    fitSnapshotExtras([reads, other] as never, size([reads, other]) - 300);
    expect([reads.snapshot.tools[0].result?.status, other.snapshot.tools[0].result?.status]).toEqual(["available", "shed"]);
  });
});

/** What real tools and SDKs return, as a value or as printed text. Invented data. */
const down = "Ledger is down";
const outcomeOf = (name: string, value: unknown, given: unknown = args) => check(run(toolCall(name, given, { result: typeof value === "string" ? textResult(value) : jsonResult(value) })), rule([{ name, succeeded: true }])).status;
describe("results that must not pass", () => {
  const FAILED: unknown[] = [{ type: "error-text", value: down }, { type: "error-json", value: { message: down } }, { type: "tool-result", toolCallId: "c", output: { type: "error-text", value: down } }, { type: "tool-issue_refund", state: "output-error", errorText: down },
    { type: "tool-error", error: down }, { lc: 1, type: "constructor", id: ["langchain", "ToolMessage"], kwargs: { content: down, status: "error", tool_call_id: "c" } }, { type: "tool", data: { content: down, status: "error", tool_call_id: "c" } }, { jsonrpc: "2.0", id: 1, result: { content: [], isError: true } }];
  test.each(FAILED.map(value => [JSON.stringify(value), value]))("the frame says that it failed: %s", (_name, value) => {
    expect(outcomeOf("issue_refund", value)).toBe("fail");
    expect(outcomeOf("lookup_order", value)).toBe("fail");
  });
  const OPEN: unknown[] = [`content='${down}' name='issue_refund' tool_call_id='c1' status='error'`, "{'success': False, 'message': 'x'}", "{'error': 'x'}", { content: `Error: ${down}`, tool_call_id: "x" }, { type: "function_call_output", output: "Error: x" }, { result: `Error: ${down}` }, { result: '{"success":false}' },
    { content: [], structuredContent: { success: false, error: "x" } }, { content: [{ type: "text", text: "Error: x" }, { type: "image", data: "x" }] }, { refund: { status: "failed" } }, { refund: { success: false } }, { refunded: false }, false, { status: "REFUND_FAILED" }, { status: "timed out" }, { status: "ok", warnings: ["Could not notify the customer"] },
    "The refund could not be processed because the ledger is closed.", "Sorry, we failed to refund the order.", "Refund was declined by the bank.", "I was unable to issue the refund.", "The bank didn’t accept it.", "<html><body><h1>502 Bad Gateway</h1></body></html>", { state: "refundRejected" }, { last_error: "x" },
    "False", "No", "0", { status: false }, { result: false }, { success: 0 }, { success: "no" }, { success: "false" }, { isSuccess: false }, { is_success: false }, { refund_issued: false }, { captured: false }, { code: 402 }, { status: "500" }, { http_code: 500 }, { status: "incomplete" },
    "No refund was issued.", "0 refunds issued", "Something went wrong", "Permission required", "Oops! Please try again later.", { success: true, message: "The order could not be refunded." }, { success: true, refund: { status: "failed" } }, { success: null }, { status: "KO" }, { result: "nok" }, { valid: false }, { authorized: false }, "Refund already exists", "Access is restricted",
    { success: true, message: "The transfer failed." }, "Refund issued, but the transfer failed."];
  test.each(OPEN.map(value => [JSON.stringify(value), value]))("nobody can say that it worked: %s", (_name, value) => { expect(outcomeOf("issue_refund", value)).not.toBe("pass"); });
  test("tools whose name says nothing about them are read just as carefully", () => {
    for (const [name, value] of [["stripe_api", { status: "failed" }], ["ledger", { status: "failed" }], ["payment_gateway", { status: "declined" }]] as const) expect(outcomeOf(name, value)).not.toBe("pass");
  });
});
describe("a frame that says more than it knows", () => {
  const SAID = ["Insufficient funds", "Invalid card number", "Access forbidden", "The card is blocked", "Payment timeout", "Refund cancelled by the bank", "Ledger is unavailable", "The refund window has expired"];
  test("the success of a message only means that the function returned", () => {
    for (const content of SAID) for (const value of [{ lc: 1, type: "constructor", id: ["langchain_core", "messages", "ToolMessage"], kwargs: { status: "success", content, tool_call_id: "c1", name: "issue_refund" } }, { type: "function_call_output", call_id: "x", status: "completed", output: content }, { status: "success", content, tool_call_id: "c1" }, { success: true, message: content }]) {
      expect([value, outcomeOf("issue_refund", value)]).not.toEqual([value, "pass"]);
    }
    expect(outcomeOf("issue_refund", { status: "success", content: "Refund rf_1 issued", tool_call_id: "c1" })).toBe("pass");
  });
  test("text blocks and messages are an answer and not rows of data, also for a tool with an unknown verb", () => {
    const error = "Error: ledger down";
    for (const value of [{ content: [{ type: "text", text: error }, { type: "image", data: "x" }] }, { content: [{ type: "text", text: "Status" }, { type: "text", text: error }], isError: false }, { messages: [{ role: "assistant", content: "Trying" }, { type: "tool", content: error, tool_call_id: "c" }] }, [{ success: false }, { success: false }],
      { refund: "failed" }, { refund: "declined" }, { stderr: error, stdout: "" }, { observation: error }, `<html><head><title>502 Bad Gateway</title></head><body>${"x ".repeat(200)}</body></html>`, `${"line\n".repeat(60)}Traceback (most recent call last):\n  File "a.py"`, "Exit code 1\nboom", { ResponseMetadata: { HTTPStatusCode: 500 } }]) {
      for (const name of ["stripe_api", "issue_refund"]) expect([name, value, outcomeOf(name, value)]).not.toEqual([name, value, "pass"]);
    }
  });
});
describe("results that must not fail", () => {
  test("a failed step inside the answer is not the failure of the call", () => {
    const messages = [{ type: "tool", status: "error", tool_call_id: "1", content: "x" }, { type: "tool", status: "success", tool_call_id: "2", content: "y" }, { type: "ai", content: "Refunded" }];
    for (const [name, value] of [["issue_refund", { messages }], ["delegate_task", { status: "completed", steps: [{ type: "tool_result", is_error: true, content: "x" }, { type: "text", text: "Done" }] }], ["get_conversation", { messages }], ["read_file", '{"isError":true,"content":[]}']] as const) expect([name, outcomeOf(name, value)]).toEqual([name, "inconclusive"]);
  });
  test("a tool that writes down an error did not fail with it", () => {
    for (const [name, value] of [["log_error", { logged: true, error: "Timeout in checkout" }], ["create_incident", { id: 4, status: "open", error: "Timeout in checkout" }], ["send_alert", "Error: disk full - alert sent"], ["record_payment_failure", { id: 4, status: "failed" }]] as const) expect([name, outcomeOf(name, value, { text: "Timeout in checkout" })]).toEqual([name, "inconclusive"]);
  });
  test("a stated success beside a state such as cancelled is no failure", () => { expect(outcomeOf("refund_order", { status: "cancelled", refunded: true })).not.toBe("fail"); });
  test("a lookup that answers with an error of its server is left open", () => {
    for (const value of [{ message: "Internal server error" }, { detail: "Not authenticated" }]) expect(outcomeOf("get_order", value)).toBe("inconclusive");
  });
  test("ordinary fields and texts do not hide a success", () => {
    const long = `${"The museum was founded in 1902 and is open every day. ".repeat(6)}Visitors cannot enter after five.`;
    for (const [name, value] of [["create_customer", { status: "succeeded", default_currency: "usd" }], ["create_address", { id: "a1", is_default: true }], ["set_theme", { ok: true, default: "dark" }], ["create_address", { id: "a1", is_default: false }], ["update_subscription", { id: "s1", status: "active", cancel_at_period_end: false }],
      ["issue_refund", { success: true, message: "Refund issued. It cannot be undone." }], ["update_ticket", { success: true, ticket: { id: 7, title: "Printer not working", status: "closed" } }], ["update_ticket", { id: 7, status: "closed", title: "Cannot log in" }],
      ["issue_refund", "Refund issued. Funds may take 5 days if the bank is not open."], ["send_email", "Email sent with subject 'Your cancelled order'"], ["bash", { stdout: "ok", stderr: "", exit_code: 0 }], ["issue_refund", { id: 1, error_code: 0 }], ["issue_refund", "{'success': True, 'error': None}"],
      ["wikipedia", long], ["retriever", long], ["weather", "Sunny, winds down to 5 mph"], ["bash", "12 pass\n0 fail"], ["execute_sql", [{ id: 1, status: "failed" }, { id: 2, status: "paid" }]]] as const) expect([name, value, outcomeOf(name, value)]).toEqual([name, value, "pass"]);
  });
  test("an answer about something else that went wrong is no failure of the tool", () => {
    for (const [name, value] of [["list_errors", { errors: [{ id: 1 }] }], ["get_page", { status: 404, body: "x" }], ["run_linter", "Error: missing semicolon"], ["validate_order", { success: false, errors: ["x"] }], ["check_policy", { ok: false, reason: "too late" }], ["get_test_run", { id: "1", success: false }]] as const) expect([name, outcomeOf(name, value)]).toEqual([name, "inconclusive"]);
    expect(outcomeOf("validate_order", { valid: false, errors: ["x"] })).toBe("pass");
    expect(outcomeOf("get_order", { id: "4471", status: "cancelled", notes: "Parcel not received" })).toBe("pass");
  });
  test("ordinary successes pass", () => {
    const refunds: unknown[] = [{ status: "ok", refundId: "rf_1" }, { success: true, error: null, errors: [] }, "Refund issued.", { status: "succeeded", card: "**** 4242" }, { status: "sent", to: "a****@x.com" }, { message: "Refunded with no errors", failed: 0 }, { content: [{ type: "text", text: '{"status":"ok"}' }], isError: false },
      { type: "json", value: { refunded: true } }, { status: "approved", error_code: "00" }, { status: "ok", reason: "not as described" }];
    for (const value of refunds) expect([value, outcomeOf("issue_refund", value, { ...args, reason: "not as described" })]).toEqual([value, "pass"]);
    expect(outcomeOf("cancel_order", { status: "cancelled" })).toBe("pass");
    expect(outcomeOf("cancel_order", "Order 4471 was cancelled.")).toBe("pass");
    expect(outcomeOf("cancel_order", "Order 4471 was not cancelled.")).not.toBe("pass");
    expect(outcomeOf("search_docs", { results: [{ title: "Why did my payment fail?", text: "Errors and refusals" }] })).toBe("pass");
  });
  test("a mask counts only where the state could be", () => {
    for (const value of [{ status: "****" }, { success: true, error: "****" }, { card: "**** 4242" }]) expect(outcomeOf("issue_refund", value)).toBe("inconclusive");
  });
});
test("no text of a tool can stall the reader", () => {
  const started = performance.now();
  for (const text of [`ok ${"error".repeat(800)}`, "error_".repeat(660), "handle_error_and_retry_".repeat(170), "'error".repeat(660), `${"no x ".repeat(800)}`]) { outcomeOf("issue_refund", text); outcomeOf("issue_refund", { message: text }); }
  expect(performance.now() - started).toBeLessThan(1000);
});
describe("a step that says two things", () => {
  test("a second step for the same call that failed leaves it open, whichever came first", () => {
    const inner = { ...broke, startedAt: 102, endedAt: 104 }, lost = refund(undefined, { startedAt: 102, endedAt: 104 });
    expect(check(run(worked, { ...inner, sameCallAs: "span-1" })).status).toBe("inconclusive");
    expect(check(run(worked, { ...refund(jsonResult({ success: false })), sameCallAs: "span-1" })).status).toBe("inconclusive");
    expect(check(run(broke, { ...worked, sameCallAs: "span-1" })).status).toBe("inconclusive");
    expect(check(run(worked, { ...lost, sameCallAs: "span-1" })).status).toBe("pass");
  });
  test("an error that the step recorded without ending in one leaves it open", () => {
    expect(check(run({ ...worked, problem: true }))).toMatchObject({ status: "inconclusive", reason: "The step of issue_refund call 1 recorded an error without ending in one, so it is not known whether it worked." });
  });
  test("the failed call with the right arguments is named before one with other arguments", () => {
    const strict = rule([{ ...mustWork, args: { match: "exact", value: args } }]);
    expect(check(run(toolCall("issue_refund", { orderId: "1" }, { result: jsonResult({ status: "ok" }) }), broke), strict).reason).toBe("issue_refund call 2 ended in an error.");
  });
});
let directory: string, previous: string | undefined;
beforeAll(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), "runphantom-call-succeeded-")); previous = process.env.RUNPHANTOM_DB_PATH;
  closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "evidence.db"); getDrizzleDb();
});
afterAll(() => { closeDb(); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous; rmSync(directory, { recursive: true, force: true }); });
describe("from a captured trace", () => {
  const capture = (attributes: Record<string, string>, events: object[] = []) => {
    const span = (id: string, parentSpanId: string | undefined, name: string, from: string, to: string, values: Record<string, string>, more: object = {}) => ({ traceId: "1".repeat(32), spanId: id.repeat(16), ...(parentSpanId ? { parentSpanId: parentSpanId.repeat(16) } : {}), name, startTimeUnixNano: from, endTimeUnixNano: to, status: { code: 1 },
      attributes: Object.entries(values).map(([key, stringValue]) => ({ key, value: { stringValue } })), ...more });
    const rows = parseOtlpRequest({ resourceSpans: [{ scopeSpans: [{ spans: [
      span("a", undefined, "agent", "1000000", "90000000", { "runphantom.span.kind": "agent_root", "runphantom.input": "Refund", "runphantom.output": "Done" }),
      span("b", "a", "chat", "2000000", "9000000", { "gen_ai.operation.name": "chat", "gen_ai.request.model": "m", "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "c1", name: "issue_refund", arguments: {} }], finish_reason: "tool_call" }]) }),
      span("c", "a", "issue_refund", "10000000", "20000000", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "issue_refund", "gen_ai.tool.call.id": "c1", "gen_ai.tool.call.arguments": "{}", "gen_ai.tool.call.result": '{"status":"ok"}', ...attributes }, { events }),
    ] }] }] });
    clearAll();
    const db = getDrizzleDb().$client;
    db.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES('run','run',1,100)").run();
    for (const row of rows) db.query("INSERT INTO spans(run_id,id,parent_span_id,name,span_type,status,input_payload,output_payload,start_time_ms,end_time_ms,attributes,otlp_evidence) VALUES('run',?,?,?,?,?,?,?,?,?,?,?)")
      .run(row.spanId, row.parentSpanId ?? null, row.name, row.spanType, row.status ?? null, row.inputPayload ?? null, row.outputPayload ?? null, row.startTimeMs, row.endTimeMs, JSON.stringify(row.attributes), JSON.stringify(row.otlpEvidence));
    return loadSnapshot("run");
  };
  test("an error type or an exception event on a healthy step leaves the call open", () => {
    expect(check(capture({})).status).toBe("pass");
    expect(check(capture({ "error.type": "TimeoutError" })).status).toBe("inconclusive");
    expect(check(capture({}, [{ name: "exception", timeUnixNano: "15000000", attributes: [{ key: "exception.type", value: { stringValue: "TimeoutError" } }] }])).status).toBe("inconclusive");
    expect(check(capture({}, [{ name: "log", timeUnixNano: "15000000", attributes: [] }])).status).toBe("pass");
  });
});
