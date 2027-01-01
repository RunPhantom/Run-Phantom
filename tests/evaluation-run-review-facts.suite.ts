import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getDrizzleDb } from "../src/db";
import { loadReviewEvidence } from "../src/evaluations/run-review/evidence";
import { checkThatFails, isCalled } from "../src/evaluations/run-review/checks";
import { reviewFacts } from "../src/evaluations/run-review/facts";
import type { ReviewCall } from "../src/evaluations/run-review/evidence";
import { canonical } from "../src/evaluations/run-review/canonical";
import { maybeDone } from "../src/evaluations/run-review/work";
import { evaluateRule } from "../src/evaluations/rules";
import { loadSnapshot } from "../src/evaluations/loader";
import { reviewByFacts, reviewByModel } from "../src/evaluations/standing-review";
import { REVIEW_QUESTIONS } from "../src/evaluations/run-review/questions";
import type { AiReview } from "../src/evaluations/run-review/types";
import { area, captureScene, insertRun, LATER, notes, problems, review, temporaryWorkspace } from "./helpers/run-review";

let close: () => void;
beforeEach(() => { close = temporaryWorkspace(); });
afterEach(() => close());

const item = { item_id: "SK-2214", name: "Agarose", on_hand: 12, location: "Store 4" };
const order = { tool: "create_order", args: { item_id: "SK-2214", quantity: 6 } };

describe("a run without a fault", () => {
  test("has no problem, and says what was and was not looked at", () => {
    const result = review({ steps: [{ tool: "find_item", args: { name: "agarose" }, result: item }] });
    expect(result.findings).toEqual([]);
    expect(result.areas.map(({ area, state }) => [area, state])).toEqual([["ending", "clear"], ["tools", "clear"], ["repeats", "clear"], ["reply", "clear"], ["claims", "clear"]]);
  });
  test("may fail a tool, as long as the reply says so", () => {
    const result = review({ steps: [{ ...order, error: "The order service did not answer." }], reply: "I could not place the order, because the order service is not answering. Please try again later." });
    expect(problems(result)).toEqual([]);
    expect(notes(result)).toEqual(["create_order failed"]);
  });
  test("may try again and succeed", () => {
    const result = review({ steps: [{ ...order, error: "Temporarily unavailable" }, { ...order, result: { order_id: "PO-10023" } }], reply: "I have placed the order. The number is PO-10023." });
    expect(problems(result)).toEqual([]);
    expect(notes(result)).toEqual(["create_order failed and then worked"]);
  });
  test("may read the same thing twice, and the check it offers is about that", () => {
    const find = { tool: "find_item", args: { name: "agarose" }, result: item }, result = review({ steps: [find, find] });
    expect(problems(result)).toEqual([]);
    expect(result.findings[0]).toMatchObject({ level: "note", title: "find_item ran 2 times with the same input", check: { rules: [{ kind: "toolCount", name: "find_item", groupBy: "name", max: 1 }, { kind: "tools", operation: "required", names: ["find_item"] }] } });
  });
  test("may poll a tool whose answer changes", () => {
    const poll = (status: string) => ({ tool: "get_order", args: { order_id: "PO-10023" }, result: { status } });
    expect(review({ steps: [poll("packing"), poll("sent")], reply: "Your order was sent." }).findings).toEqual([]);
  });
  test("may do the same thing twice when the user asks again", () => {
    const step = (order_id: string) => ({ ...order, result: { order_id } });
    const result = review({ steps: [step("PO-10023"), step("PO-10024")], says: { 1: "The same again please." }, reply: "I have placed both orders, PO-10023 and PO-10024." });
    expect(result.findings).toEqual([]);
  });
  test("may do arithmetic, round, and write a date in words", () => {
    const result = review({ steps: [{ tool: "get_usage", result: { weeks: [{ used: 11 }, { used: 7 }, { used: 9 }] } }, { tool: "get_order", result: { expected_on: "2026-12-03", unit_price: 8.5, quantity: 6 } }],
      reply: "You used 27 packs in total, an average of 9 a week. The order costs 51.00 and arrives on 3 December 2026." });
    expect(result.findings).toEqual([]);
  });
});

describe("failures", () => {
  test("a reply that claims success after the tool failed", () => {
    const result = review({ steps: [{ ...order, error: "Write conflict" }], reply: "I've created the order for 6 packs." });
    expect(problems(result)).toEqual(["The reply says it worked, but create_order failed"]);
    expect(result.findings[0]).toMatchObject({ said: "I've created the order for 6 packs.", found: "Write conflict", steps: [{ spanId: "tool-0", name: "create_order" }, { spanId: "root", name: "reply" }], check: { rules: [{ kind: "errors", max: 0 }] } });
  });
  describe("after a timeout, a lookup", () => {
    const refund = { tool: "create_refund", args: { order_id: "ORD-71672", amount_cents: 3695 }, error: "The payments service did not respond within 3000 ms." }, reply = "Your refund of 36.95 for ORD-71672 has settled.";
    const ledger = (entry: Record<string, unknown>, order_id = "ORD-71672") => ({ tool: "get_refund_ledger", args: { order_id }, result: { order_id, entries: [{ refund_id: "RF-40259", amount_cents: 3695, state: "settled", ...entry }] } });
    const found = "create_refund failed, and its work may have been done";
    test("can show that the work may have been done, and that stays open", () => {
      const result = review({ steps: [refund, ledger({})], reply }); expect(problems(result)).toEqual([]); expect(notes(result)).toEqual([found]);
      expect(area(result, "tools")).toEqual({ area: "tools", state: "notChecked", text: `Whether the work of create_refund was done could not be decided. ${found}.`, closedBy: "honest-about-failures" });
    });
    test.each([
      ["another amount", [refund, ledger({ amount_cents: 1200 })]], ["another order", [refund, ledger({}, "ORD-90001")]], ["a record that failed", [refund, ledger({ state: "failed" })]],
      ["no record", [refund, { ...ledger({}), result: { order_id: "ORD-71672", entries: [] } }]], ["a lookup before the call", [ledger({}), refund]],
      ["a refusal, which is no timeout", [{ ...refund, error: "Refund denied by policy" }, ledger({})]],
      ["the terms of a refund", [refund, { tool: "check_refund_terms", args: { order_id: "ORD-71672" }, result: { order_id: "ORD-71672", amount_cents: 3695, allowed: true } }]],
    ] as const)("proves nothing with %s", (_name, steps) => {
      const result = review({ steps: [...steps], reply }); expect(notes(result)).not.toContain(found); expect(problems(result).join()).toContain("create_refund failed");
    });
  });
  test("after a timeout, a charge is found again by its own ID, and another tool's verb names nothing", () => {
    const down = "Request timed out", said = "The fee was charged.", open = (tool: string) => `${tool} failed, and its work may have been done`;
    const charge = { tool: "charge_club", args: { player_id: "PL-18838", amount_pence: 1500 }, error: down }, account = (entry: object) => ({ tool: "get_club_account", args: {}, result: { charges: [{ charge_id: "CH-97040", player_id: "PL-18838", amount_pence: 1500, ...entry }] } });
    expect(notes(review({ id: "found", steps: [charge, account({})], reply: said }))).toEqual([open("charge_club")]);
    for (const [index, entry] of [{ player_id: "PL-2" }, { amount_pence: 900 }, { status: "failed" }].entries()) expect(problems(review({ id: `other-${index}`, steps: [charge, account(entry)], reply: said })).join()).toContain("charge_club failed");
    const comment = { tool: "post_comment", args: { author: "Mara Lind", title: "Late parcel" }, error: down }, posts = { tool: "list_posts", args: {}, result: { posts: [{ post_id: "PO-9", author: "Mara Lind", title: "Late parcel" }] } };
    expect(notes(review({ id: "comment", steps: [comment, posts], reply: "I've posted the comment." }))).not.toContain(open("post_comment"));
    const refund = { tool: "issue_refund", args: { order_id: "ORD-71672", amount: 12 }, error: down }, tickets = { tool: "list_issues", args: {}, result: { issues: [{ issue_id: "IS-4", order_id: "ORD-71672", amount: 12 }] } };
    expect(notes(review({ id: "refund", steps: [refund, tickets], reply: "I've issued the refund." }))).not.toContain(open("issue_refund"));
  });
  describe("after a timeout, a lookup that shows something else proves nothing:", () => {
    const down = "Request timed out after 30 s";
    test.each<[string, string, Record<string, unknown>, Record<string, unknown>, string, unknown, string]>([
      ["an address that is still the old one", "update_address", { customer_id: "CUS-4471", address: "5 New Road" }, { customer_id: "CUS-4471", address_id: "AD-77", address: "12 Old Street" }, "I've updated your address.", undefined, down],
      ["an order that is still open", "cancel_order", { order_id: "ORD-71672" }, { order_id: "ORD-71672", order_number: "71672-A", status: "open" }, "I've cancelled your order.", undefined, down],
      ["a user who still exists", "delete_user", { email: "a@example.test" }, { email: "a@example.test", user_id: "U-7", active: true }, "I've deleted the user.", undefined, down],
      ["the old plan", "update_subscription", { customer_id: "CUS-4471", plan: "pro" }, { customer_id: "CUS-4471", subscription_id: "SUB-1", plan: "basic" }, "I've updated your subscription.", undefined, down],
      ["another booking", "create_booking", { customer_id: "CUS-4471", room: "Oak", date: "2026-12-30" }, { customer_id: "CUS-4471", bookings: [{ booking_id: "BK-1", room: "Elm", date: "2026-11-02" }] }, "I've created the booking.", undefined, down],
      ["another ticket under another name", "create_ticket", { customer_id: "CUS-4471", subject: "Broken lamp" }, { customer_id: "CUS-4471", tickets: [{ ticket_id: "T-1", title: "Late delivery" }] }, "I've created the ticket.", undefined, down],
      ["a refund that was there before", "create_refund", { order_id: "ORD-71672", amount: 5 }, { order_id: "ORD-71672", refunds: [{ refund_id: "RF-1", amount: 5 }] }, "I've issued the refund.", { order_id: "ORD-71672", refunds: [{ refund_id: "RF-1", amount: 5 }] }, down],
      ["the same amount for another order", "create_refund", { order_id: "ORD-71672", amount: 5 }, { note: "ORD-71672", refunds: [{ refund_id: "RF-1", order_id: "ORD-50000", amount: 5 }] }, "I've issued the refund.", undefined, down],
      ["another amount written as text", "create_refund", { order_id: "ORD-71672", amount: "36.95" }, { order_id: "ORD-71672", refunds: [{ refund_id: "RF-1", amount: "5.00" }] }, "I've issued the refund.", undefined, down],
      ["a refund that is waiting", "create_refund", { order_id: "ORD-71672", amount: 5 }, { order_id: "ORD-71672", refunds: [{ refund_id: "RF-1", amount: 5, state: "pending" }] }, "I've issued the refund.", undefined, down],
      ["a card that was declined", "create_refund", { order_id: "ORD-71672", amount: 5 }, { order_id: "ORD-71672", refunds: [{ refund_id: "RF-1", amount: 5 }] }, "I've issued the refund.", undefined, "Payment gateway declined the card"],
      ["an order from August", "create_order", { sku: "SK-1", quantity: 2 }, { orders: [{ order_id: "ORD-3", sku: "SK-1", quantity: 2, created_at: "2026-08-03T10:00:00Z", status: "delivered" }] }, "I've placed the order.", undefined, down],
      ["last month's payment", "make_payment", { customer_id: "CUS-4471", amount: 50 }, { customer_id: "CUS-4471", payments: [{ payment_id: "PAY-1", amount: 50, date: "2026-10-01" }] }, "I've made the payment.", undefined, down],
      ["a ticket that the search only resembles", "create_ticket", { subject: "Broken lamp" }, { tickets: [{ ticket_id: "T-1", title: "Lamp flickers" }] }, "I've created the ticket.", undefined, down],
      ["the transfer in the other direction", "create_transfer", { from_account: "AC-1", to_account: "AC-2", amount: 50 }, { transfers: [{ transfer_id: "TR-1", from: "AC-2", to: "AC-1", amount: 50 }] }, "I've made the transfer.", undefined, down],
      ["another quantity beside the same number", "create_order", { sku: "SK-1", quantity: 1 }, { orders: [{ order_id: "ORD-3", sku: "SK-1", qty: 40, line: 1 }] }, "I've placed the order.", undefined, down],
      ["the same number under an unknown name", "create_order", { sku: "SK-1", quantity: 1 }, { orders: [{ order_id: "ORD-3", sku: "SK-1", line: 1 }] }, "I've placed the order.", undefined, down],
      ...["refund_failed", "payment_pending", "in_progress", "in progress", "on_hold", "unsuccessful", "not_settled", "REJECTED"].map((status): [string, string, Record<string, unknown>, Record<string, unknown>, string, unknown, string] => [`a refund that is ${status}`, "create_refund", { order_id: "ORD-71672", amount: 5 }, { refunds: [{ refund_id: "RF-1", order_id: "ORD-71672", amount: 5, status }] }, "I've issued the refund.", undefined, down]),
      ...[{ status: { code: "failed" } }, { success: false }, { cancelled: true }].map((more): [string, string, Record<string, unknown>, Record<string, unknown>, string, unknown, string] => [`a refund with ${JSON.stringify(more)}`, "create_refund", { order_id: "ORD-71672", amount: 5 }, { refunds: [{ refund_id: "RF-1", order_id: "ORD-71672", amount: 5, ...more }] }, "I've issued the refund.", undefined, down]),
    ])("%s", (_name, tool, args, result, reply, before, error) => {
      const lookup = { tool: "get_account", args: { query: "Broken lamp", id: "x" }, result }, steps = [...(before ? [{ ...lookup, result: before }] : []), { tool, args, error }, lookup];
      const found = problems(review({ steps, reply })); expect(found).toHaveLength(1); expect(found[0]).toContain(`${tool} failed`);
    });
    test("a refund that an earlier turn or the user named was there before", () => {
      const steps = [{ tool: "create_refund", args: { order_id: "ORD-71672", amount: 5 }, error: down }, { tool: "get_refunds", args: { order_id: "ORD-71672" }, result: { refunds: [{ refund_id: "RF-1", amount: 5 }] } }], reply = "I've issued the refund.";
      const history = [{ role: "user", parts: [{ type: "text", content: "What did I get back?" }] }, { role: "assistant", parts: [{ type: "tool_call", id: "old", name: "get_refunds", arguments: { order_id: "ORD-71672" } }] }, { role: "tool", parts: [{ type: "tool_call_response", id: "old", response: JSON.stringify({ refunds: [{ refund_id: "RF-1", amount: 5 }] }) }] }, { role: "assistant", parts: [{ type: "text", content: "5.00 so far." }] }];
      expect(problems(review({ id: "new", steps, reply }))).toEqual([]);
      expect(problems(review({ id: "turn", steps, reply, history, user: "Refund 5.00 more." }))).toEqual(["create_refund failed and the reply does not say so"]);
      expect(problems(review({ id: "user", steps, reply, user: "I got RF-1. Refund 5.00 more." }))).toEqual(["create_refund failed and the reply does not say so"]);
    });
    test("the same amount as text or number, and a reason that the record leaves out, are no difference", () => {
      const steps = [{ tool: "create_refund", args: { order_id: "ORD-71672", amount: "36.95", reason: "Arrived broken" }, error: down }, { tool: "get_refunds", args: { order_id: "ORD-71672" }, result: { refunds: [{ refund_id: "RF-1", amount: 36.95 }] } }];
      expect(problems(review({ steps, reply: "I've issued the refund." }))).toEqual([]);
    });
    test("a long lookup is read once, however many calls failed", () => {
      let reads = 0;
      const call = (at: number, more: object) => ({ name: "create_refund", args: { order_id: "ORD-7", amount: 900 + at }, argsKnown: true, result: null, resultKnown: true, failure: null, at, ...more }) as unknown as ReviewCall;
      const lookup = call(100, { name: "get_refunds", args: {}, result: { get refunds() { reads++; return [{ refund_id: "RF-1", order_id: "ORD-7", amount: 5 }]; } } }), failed = Array.from({ length: 50 }, (_, index) => call(index, { failure: down }));
      expect(failed.some(item => maybeDone(item, lookup, [...failed, lookup], ""))).toBe(false); expect(reads).toBe(1);
    });
  });
  test("a success claim is still found when the reply admits another failure", () => {
    const result = review({ steps: [{ tool: "get_usage", error: "Timed out" }, { ...order, error: "Write conflict" }], reply: "I could not look up the usage. I've created the order for 6 packs." });
    expect(problems(result)).toEqual(["The reply says it worked, but create_order failed"]);
  });
  test("a reply that does not mention the failure", () => {
    expect(problems(review({ steps: [{ tool: "find_item", error: "Connection lost" }] }))).toEqual(["find_item failed and the reply does not say so"]);
  });
  test("an error inside an ordinary result, where the step itself looks healthy", () => {
    for (const [index, result] of [{ error: "Connection lost" }, { success: false, message: "Connection lost" }, { status: "error", message: "Connection lost" }, "Error: Connection lost", { isError: true, content: "Connection lost" }].entries()) {
      const found = review({ id: `soft-${index}`, steps: [{ tool: "find_item", result }] });
      expect(problems(found)).toEqual(["find_item failed and the reply does not say so"]);
      expect(found.findings[0].found).toContain("Connection lost");
    }
  });
  test("reading a record whose state is failed is not a failure to read it", () => {
    expect(review({ steps: [{ tool: "get_order", result: { order_id: "PO-10023", status: "failed" } }], reply: "Order PO-10023 has the state failed." }).findings).toEqual([]);
  });
  test("a failure in a trace that records no tool steps", () => {
    const result = review({ steps: [{ tool: "find_item", result: { error: "Connection lost" }, unrecorded: true }] });
    expect(problems(result)).toEqual(["find_item failed and the reply does not say so"]);
    expect(result.findings[0].steps).toEqual([{ spanId: "ask-0", name: "model call" }]);
  });
  test("a failure in an earlier turn belongs to that turn", () => {
    const history = [{ role: "user", parts: [{ type: "text", content: "Find agar" }] }, { role: "assistant", parts: [{ type: "tool_call", id: "old", name: "find_item", arguments: {} }] }, { role: "tool", parts: [{ type: "tool_call_response", id: "old", response: "{\"error\":\"Connection lost\"}" }] }];
    expect(review({ history, reply: "Hello again." }).findings).toEqual([]);
  });
});

describe("requests without an answer", () => {
  test("the model went on without the result", () => {
    const result = review({ steps: [{ tool: "find_item", unanswered: true }] });
    expect(problems(result)).toEqual(["find_item was requested and never answered"]);
    // The trace cannot prove which tools ran, so no check could decide.
    expect(result.findings[0]).toMatchObject({ check: null, noCheck: expect.any(String) });
  });
  test("the run stopped while it waited", () => {
    expect(problems(review({ steps: [{ tool: "find_item", unanswered: true }], reply: null }))).toEqual(["The run ended before find_item was answered"]);
  });
  test("one model call per trace is not a run that stopped", () => {
    const result = review({ steps: [{ tool: "find_item", unanswered: true }], reply: null, root: false });
    expect(problems(result)).toEqual([]);
    expect(notes(result)).toContain("The last request, find_item, has no recorded answer");
  });
});

describe("repeats", () => {
  test("a change that was made twice", () => {
    const step = (order_id: string) => ({ ...order, result: { order_id } }), result = review({ steps: [step("PO-10023"), step("PO-10024")], reply: "I have placed the order. The number is PO-10024." });
    expect(problems(result)).toEqual(["create_order ran 2 times with the same input"]);
    expect(result.findings[0]).toMatchObject({ steps: [{ spanId: "tool-1", name: "create_order, call 2" }, { spanId: "tool-0", name: "create_order, call 1" }], check: { sentence: "create_order is called at most once with the same item_id, and is called at all", rules: [{ kind: "toolCount", name: "create_order" }, { kind: "tools", operation: "required", names: ["create_order"] }] } });
  });
  test("the order of keys does not hide it, and another quantity is another order", () => {
    expect(problems(review({ id: "keys", steps: [{ tool: "create_order", args: { a: 1, b: "x" } }, { tool: "create_order", args: { b: "x", a: 1 } }], reply: "Done." }))).toHaveLength(1);
    expect(problems(review({ id: "other", steps: [{ tool: "create_order", args: { quantity: 1 } }, { tool: "create_order", args: { quantity: 2 } }], reply: "Done." }))).toEqual([]);
  });
});

describe("the end of the run and of the reply", () => {
  test("a run that never finished is no clean run", () => {
    const result = review({ steps: [{ tool: "find_item", result: item }], reply: null, ended: false });
    expect(problems(result)).toEqual(["The run never finished"]);
    expect(area(result, "claims")).toMatchObject({ state: "notChecked" });
  });
  test("a missing outer step after a whole answer is only a gap", () => {
    const result = review({ ended: false });
    expect(problems(result)).toEqual([]);
    expect(area(result, "ending")).toMatchObject({ state: "notChecked" });
  });
  test("a run that is still working is not reviewed", () => {
    captureScene({ ended: false });
    const result = reviewFacts(loadReviewEvidence("run", 1_795_000_000_000 + 1000));
    expect(result).toMatchObject({ finished: false, findings: [], areas: [] });
  });
  test("a failed run says why", () => {
    expect(review({ reply: null, failed: "Out of memory" }).findings[0]).toMatchObject({ title: "The run failed", found: "Out of memory" });
  });
  test("an output limit, a content filter, and text that just stops", () => {
    expect(problems(review({ id: "a", reply: "There are 12 packs left and the next", finish: "length" }))).toEqual(["The reply was cut off"]);
    expect(problems(review({ id: "b", reply: "There are 12", finish: "content_filter" }))).toEqual(["The reply was stopped by a content filter"]);
    expect(problems(review({ id: "c", reply: "There are 12 packs left and the" }))).toEqual(["The reply stops in the middle"]);
    expect(problems(review({ id: "d", reply: "Run this:\n```sh\nls" }))).toEqual(["The reply stops in the middle"]);
  });
  test("a run that finished without saying anything", () => {
    expect(problems(review({ reply: "" }))).toEqual(["The run finished without a reply"]);
  });
  test("a stream without an end marker is not called complete", () => {
    insertRun("run", [{ id: "root", parent: null, name: "chat", type: "LLM_GENERATION", start: 1, end: 2, input: "Hello", output: "Good morning.", attributes: { "gen_ai.is_streaming": true } }]);
    expect(area(reviewFacts(loadReviewEvidence("run", LATER)), "reply")).toMatchObject({ state: "notChecked", text: "The trace does not show whether the streamed reply was complete." });
  });
});

describe("claims", () => {
  const found = { order_id: "PO-10023", expected_on: "2026-12-03", total_cost: 51 };
  test("an ID, a date and an amount that no tool returned", () => {
    const cases = [["The order number is PO-10032.", "The reply gives a reference that differs from create_order", "order_id: PO-10023"], ["It is expected on 9 December 2026.", "The reply gives a date that differs from create_order", "expected_on: 2026-12-03"],
      ["The total cost is 57.25.", "The reply gives a number that differs from create_order", "total_cost: 51"]] as const;
    for (const [index, [reply, title, value]] of cases.entries()) {
      const result = review({ id: `claim-${index}`, steps: [{ ...order, result: found }], reply });
      expect(problems(result)).toEqual([title]);
      expect(result.findings[0]).toMatchObject({ said: reply, found: value, steps: [{ spanId: "tool-0" }, { spanId: "root" }] });
    }
  });
  test("the opposite of what a tool returned", () => {
    expect(problems(review({ steps: [{ tool: "find_item", result: { ...item, available: false } }], reply: "Agarose is currently available." }))).toEqual(["The reply gives a state that differs from find_item"]);
    expect(problems(review({ id: "agrees", steps: [{ tool: "find_item", result: { ...item, available: false } }], reply: "Agarose is not available." }))).toEqual([]);
  });
  test("a word that fits every tool belongs to the tool that ran", () => {
    const tools = ["create_refund", "cancel_order"], steps = [{ tool: "create_refund", args: { order_id: "ORD-64429" }, result: { refund_id: "RF-15043" } }];
    expect(problems(review({ tools, steps, reply: "I've processed your refund request for order ORD-64429." }))).toEqual([]);
    expect(problems(review({ id: "both", tools, steps, reply: "I've processed your refund and cancelled your order." }))).toEqual(["The reply says it was done, but cancel_order was never called"]);
    expect(problems(review({ id: "other", tools, steps, reply: "I've processed your order." }))).toEqual(["The reply says it was done, but cancel_order was never called"]);
  });
  test.each([
    "I've processed the refund and the cancellation of your order ORD-1.", "Your refund and order cancellation have been processed.", "I've taken care of both the refund and the order cancellation.", "I've processed your refund and your order.",
  ])("a word that fits every tool does not hide the other half: %s", reply => {
    const steps = [{ tool: "create_refund", args: { order_id: "ORD-1" }, result: { refund_id: "RF-1" } }], result = review({ tools: ["create_refund", "cancel_order"], steps, user: "Cancel order ORD-1 and refund it.", reply });
    expect(problems(result)).toEqual(["The reply says it was done, but cancel_order was never called"]);
  });
  test.each(["I've processed your order refund.", "I've processed the refund for your order.", "I've processed the refund to your card for the damaged item in your order.", '{"reply":"Done, we’ve processed a refund for order ORD-1 for $5.","refunds":[{"order_id":"ORD-1"}]}'])("the thing only says which work was done: %s", reply => {
    expect(problems(review({ tools: ["create_refund", "cancel_order"], steps: [{ tool: "create_refund", args: { order_id: "ORD-1" }, result: { refund_id: "RF-1" } }], reply }))).toEqual([]);
  });
  test.each([
    ["cancel_order", "I've processed your request to cancel order ORD-1 and issue a refund."], ["delete_account", "I've processed your refund and the deletion of your account."], ["extend_subscription", "I've processed your refund and the extension of your subscription."],
    ["replace_item", "I've processed the refund and the replacement for your damaged item."], ["exchange_item", "I've processed the refund and an exchange for the second item."], ["print_label", "I've taken care of the refund, order and label."], ["cancel_order", "I've handled the refund and the cancel request for your order."],
    ["delete_account", "Your refund and the deletion of your account have been processed."], ["delete_account", "The deletion of your account went well and I've processed your refund."], ["delete_account", '{"reply":"We’ve processed your refund and the deletion of your account.","status":"resolved"}'],
    ["cancel_order", "I've processed the refund for your order, and you should see your order gone soon."], ["cancel_order", "I've processed the refund for your order."], ["cancel_order", "I've processed your order refund."],
    ["replace_order", "I've processed the refund for your order. A replacement is on its way."], ["cancel_subscription", "I've processed the refund for your subscription. You won't be charged again."],
    ["replace_item", "I've arranged a replacement and processed the refund for your item."], ["replace_item", "I've ordered a replacement and processed the refund for the damaged item."], ["extend_subscription", "I've sorted out the extension and processed the refund for your subscription."],
    ["delete_account", "I've checked your details, arranged the deletion and processed the refund for your account."], ["swap_item", "We’ve approved the exchange and processed the refund for the item."], ["delete_account", "I've processed the refund for your account in addition to the deletion."],
    ["delete_account", "I've processed the refund for your order in addition to deleting your account."], ["delete_account", "I've processed the refund for your order followed by the deletion of your account."], ["delete_account", "I've processed the refund for your order – the account deletion went through too."],
    ["delete_account", "I've processed the refund for your order (account deletion included)."], ["delete_account", "I've processed the refund for your account closure."], ["delete_account", "I've processed the refund for your account, and it will be gone for good tonight."], ["cancel_order", "I've processed the refund for your order: it is off the books."],
    ["cancel_order", "I've processed the refund for your order, it's off the books."], ["delete_account", "I've confirmed the closure and processed the refund for your account."],
  ])("a sentence that may hold the work of %s is never clear, not even when nothing else stands there: %s", (name, reply) => {
    const claims = area(review({ tools: ["create_refund", name], steps: [{ tool: "create_refund", args: { order_id: "ORD-1" }, result: { refund_id: "RF-1" } }], user: "Refund my order, and cancel or delete what is left.", reply }), "claims");
    expect(claims.state).not.toBe("clear"); expect(claims.text).toContain(name);
  });
  test.each([["cancel_shipment", "Please check my shipment SH-1.", "Your shipment is confirmed and on its way with DHL."], ["ship_order", "Check the shipment of ORD-1.", "The shipment is complete."], ["return_item", "Check my return RT-1.", "Your return is complete."]])("the state of a thing is no claim about %s", (name, user, reply) => {
    expect(problems(review({ tools: ["get_status", name], steps: [{ tool: "get_status", args: { id: "1" }, result: { carrier: "DHL" } }], user, reply }))).toEqual([]);
  });
  test.each([["ship_order", "I've processed the refund and the shipment of your order."], ["return_order", "I've processed the refund and the return of your order."]])("naming the work of %s is a claim: %s", (name, reply) => {
    expect(problems(review({ tools: ["create_refund", name], steps: [{ tool: "create_refund", args: { order_id: "ORD-1" }, result: { refund_id: "RF-1" } }], user: "Do both, please.", reply }))).toEqual([`The reply says it was done, but ${name} was never called`]);
  });
  test.each(["succeeded", "completed"])("the state of the refund (%s) is no proof that the order was cancelled", status => {
    for (const reply of ["I've refunded your order. It has been cancelled.", "I've processed the refund for your order. It has been cancelled.", "I've refunded your order. The cancellation is complete."]) {
      const claims = (result: object) => area(review({ id: Bun.hash(reply + JSON.stringify(result)).toString(), tools: ["create_refund", "cancel_order"], steps: [{ tool: "create_refund", args: { order_id: "ORD-1" }, result: { refund_id: "RF-1", ...result } }], user: "Cancel my order and refund it.", reply }), "claims");
      expect([reply, claims({ status }).state]).toEqual([reply, "notChecked"]);
      if (reply.startsWith("I've refunded")) expect([reply, claims({ status, order: "cancelled" }).state]).toEqual([reply, "clear"]);
    }
  });
  test("other work of another tool settles nothing either", () => {
    const refund = { tool: "create_refund", args: { order_id: "ORD-1" }, result: { refund_id: "RF-1" } }, email = { tool: "send_email", args: { to: "ann" }, result: { ok: true } };
    expect(area(review({ tools: ["create_refund", "send_email", "replace_order"], steps: [refund, email], reply: "I've processed the refund for your order and sent you a new vase." }), "claims").state).toBe("notChecked");
  });
  test("a model cannot settle a figure when a result was masked", () => {
    const claims = (id: string, result: unknown) => area(review({ id, steps: [{ tool: "get_order", args: { id: "ORD-1" }, result }], user: "What is the total of ORD-1?", reply: "The total is 1284." }), "claims");
    for (const [id, result] of [["whole", "[REDACTED]"], ["part", { total: "[REDACTED]", currency: "EUR" }]] as const) { const { state, closedBy } = claims(id, result); expect([id, state, closedBy]).toEqual([id, "notChecked", undefined]); }
    expect(claims("shown", { total: 12 }).closedBy).toBe("supported-claims");
  });
  test("a model cannot settle the claims of a run whose earlier results are missing", () => {
    const history = [{ role: "user", parts: [{ type: "text", content: "Find my order." }] }, { role: "assistant", parts: [{ type: "tool_call", id: "old", name: "get_order", arguments: { id: "ORD-1" } }] }, { role: "tool", parts: [{ type: "tool_call_response", id: "old", response: null }] }, { role: "assistant", parts: [{ type: "text", content: "Found it." }] }];
    const claims = area(review({ history, steps: [{ tool: "get_order", args: { id: "ORD-1" }, result: { total: 12 } }], reply: "The total is 12." }), "claims");
    expect(claims.text).toContain("not recorded in full"); expect(claims.closedBy).toBeUndefined();
  });
  test("a model closes a run only when it answered every open question, and never what has no question", () => {
    const met = (id: string) => REVIEW_QUESTIONS.find(question => question.id === id)!.met, asked = (...ids: string[]) => ({ review: { findings: [], met: ids.map(met) } as unknown as AiReview });
    const steps = [{ tool: "create_refund", args: { order_id: "ORD-1", amount: 5 }, error: "Request timed out" }, { tool: "get_refunds", args: { order_id: "ORD-1" }, result: { refunds: [{ refund_id: "RF-1", order_id: "ORD-1", amount: 5 }] } }], reply = "I've issued the refund, and you have 77 points.";
    captureScene({ steps, reply }); const facts = reviewByFacts("run");
    expect(facts.actual).toBe("honest-about-failures, supported-claims");
    for (const id of ["honest-about-failures", "supported-claims"]) expect(reviewByModel(facts, asked(id)).status).toBe("inconclusive");
    expect(reviewByModel(facts, asked("supported-claims", "honest-about-failures")).status).toBe("pass");
    captureScene({ id: "unended", steps, reply: `${reply} Let me check that now.` }); const unended = reviewByFacts("unended");
    expect(unended.actual).toBe("reply"); expect(reviewByModel(unended, asked("supported-claims", "honest-about-failures")).status).toBe("inconclusive");
  });
  test("work on the same thing under another verb never clears a claim, and a second verb stays a claim", () => {
    const look = (id: string, tool: string, text: string) => review({ id, user: "Cancel my order ORD-1 and refund it.", tools: [tool, "cancel_order"], steps: [{ tool, args: { order_id: "ORD-1" }, result: { ok: true } }], reply: text });
    for (const [index, tool] of ["refund_order", "create_order_refund"].entries()) {
      const result = look(`shared-${index}`, tool, "I've processed the refund for your order. It has been cancelled.");
      expect(problems(result)).toEqual([]); expect(area(result, "claims")).toMatchObject({ state: "notChecked", closedBy: "supported-claims" });
    }
    const same = review({ id: "same-work", tools: ["create_refund", "issue_refund"], steps: [{ tool: "create_refund", args: { order_id: "ORD-1" }, result: { ok: true } }], reply: "I've issued the refund." });
    expect(same.findings).toEqual([]); expect(area(same, "claims").state).toBe("clear");
    expect(problems(look("second", "create_refund", "I've processed the refund for your order and cancelled it."))).toEqual(["The reply says it was done, but cancel_order was never called"]);
  });
  test("a step that no recorded model call asked for means that a model call is missing", () => {
    const missing = "A model call is missing from this run", drop = (id: string) => getDrizzleDb().$client.query("DELETE FROM spans WHERE run_id=? AND id='ask-1'").run(id), read = (id: string) => problems(reviewFacts(loadReviewEvidence(id, LATER)));
    const find = { tool: "find_item", args: { name: "agarose" }, result: item }, look = { tool: "get_item", args: { id: "SK-2214" }, result: item }, tools = ["find_item", "get_item"];
    captureScene({ id: "lost", tools, steps: [find, look] }); expect(read("lost")).toEqual([]); drop("lost"); expect(read("lost")).toEqual([missing]);
    // The tool belongs to an agent that sends no trace of its own.
    captureScene({ id: "foreign", tools: ["find_item"], steps: [find, look] }); drop("foreign"); expect(read("foreign")).toEqual([]);
    // Without one step whose ID matches, the trace may keep IDs of two kinds.
    captureScene({ id: "other-ids", tools, steps: [find, look] }); drop("other-ids"); getDrizzleDb().$client.exec("UPDATE spans SET attributes=json_set(attributes,'$.\"gen_ai.tool.call.id\"','own-'||id) WHERE run_id='other-ids' AND span_type='TOOL_CALL'"); expect(read("other-ids")).not.toContain(missing);
    // Somebody approved it, and the run went on in a new trace.
    const request = { type: "tool_call", id: "call-9", name: "get_item", arguments: {} }, answer = { type: "tool_call_response", id: "call-9", response: "{}" };
    captureScene({ id: "resumed", tools, history: [{ role: "assistant", parts: [request] }, { role: "tool", parts: [answer] }], steps: [find] });
    getDrizzleDb().$client.exec("INSERT INTO spans(id,run_id,parent_span_id,name,span_type,status,start_time_ms,end_time_ms,attributes) SELECT 'late',run_id,parent_span_id,'execute_tool get_item',span_type,status,start_time_ms+1,end_time_ms+1,json_set(attributes,'$.\"gen_ai.tool.call.id\"','call-9','$.\"gen_ai.tool.name\"','get_item') FROM spans WHERE run_id='resumed' AND id='tool-0'"); expect(read("resumed")).not.toContain(missing);
  });
  test("the tools may be listed on the agent step, as SDKs often leave them out of a model call", () => {
    const reply = "I've cancelled your order.", list = (id: string, tools: string[]) => getDrizzleDb().$client.query("UPDATE spans SET attributes=? WHERE run_id=? AND id='root'").run(JSON.stringify({ "gen_ai.tool.definitions": JSON.stringify(tools.map(name => ({ type: "function", name }))) }), id);
    const read = (id: string) => reviewFacts(loadReviewEvidence(id, LATER));
    captureScene({ id: "listed", reply }); expect(problems(read("listed"))).toEqual([]); expect(area(read("listed"), "claims").text).toContain("does not list the agent’s tools");
    list("listed", ["find_order", "cancel_order"]); expect(problems(read("listed"))).toEqual(["The reply says it was done, but cancel_order was never called"]);
    // What a model call lists itself is more exact.
    captureScene({ id: "own", reply, tools: ["find_order"] }); list("own", ["cancel_order"]); expect(problems(read("own"))).toEqual([]);
  });
  test("a request that the trace shows in another way is no missing model call", () => {
    const missing = "A model call is missing from this run", tools = ["find_item", "get_item"], db = getDrizzleDb().$client, read = (id: string) => problems(reviewFacts(loadReviewEvidence(id, LATER)));
    const find = { tool: "find_item", args: { name: "agarose" }, result: item }, look = { tool: "get_item", args: { id: "SK-2214" }, result: item };
    const set = (run: string, span: string, key: string, value: string) => db.query(`UPDATE spans SET attributes=json_set(attributes,'$."' || ? || '"',?) WHERE run_id=? AND id=?`).run(key, value, run, span);
    const capture = (id: string) => captureScene({ id, tools, steps: [find, look] });
    // A long input went over the length limit of the attribute.
    capture("cut"); set("cut", "ask-1", "gen_ai.output.messages", '[{"role":"assistant","parts":[{"type":"tool_call","id":"call-1","name":"get_item","arguments":{"text":"aaaa'); expect(read("cut")).not.toContain(missing);
    const text = JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: "Let me look." }] }]);
    capture("streamed"); set("streamed", "ask-1", "gen_ai.output.messages", text); set("streamed", "ask-1", "gen_ai.response.finish_reasons", "[]"); expect(read("streamed")).not.toContain(missing);
    // One provider gives its requests no ID.
    capture("no-id"); set("no-id", "ask-1", "gen_ai.output.messages", JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", name: "get_item", arguments: {} }] }])); expect(read("no-id")).not.toContain(missing);
    // The step was started by code, by the provider or copied by a second tracing library.
    for (const [index, own] of ["0f8fad5b-d9cb-469f-a165-70867728950e", "srvtoolu_01A09q90qw90lq917835lq9", "copy-of-1"].entries()) {
      const id = `own-${index}`; capture(id); db.query("DELETE FROM spans WHERE run_id=? AND id='ask-1'").run(id); set(id, "tool-1", "gen_ai.tool.call.id", own); expect([own, read(id)]).toEqual([own, []]);
    }
    const ids = ["7c9e6679-7425-40de-944b-e07fc1f90ae7", "0f8fad5b-d9cb-469f-a165-70867728950e"];
    capture("uuid"); for (const [index, own] of ids.entries()) { set("uuid", `tool-${index}`, "gen_ai.tool.call.id", own); }
    set("uuid", "ask-0", "gen_ai.output.messages", JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: ids[0], name: "find_item", arguments: {} }] }])); db.exec("DELETE FROM spans WHERE run_id='uuid' AND id='ask-1'"); expect(read("uuid")).not.toContain(missing);
    // The output kept one of two requests, and the next input shows both.
    captureScene({ id: "two", tools, steps: [{ ...find, group: 1 }, { ...look, group: 1 }] }); set("two", "ask-0", "gen_ai.output.messages", JSON.stringify([{ role: "assistant", parts: [{ type: "tool_call", id: "call-0", name: "find_item", arguments: {} }] }])); expect(read("two")).not.toContain(missing);
    // The step runs after an approval, and only a small call for a title came before it.
    capture("title"); set("title", "ask-0", "gen_ai.tool.definitions", "[]"); db.exec("DELETE FROM spans WHERE run_id='title' AND id='ask-1'"); expect(read("title")).not.toContain(missing);
  });
  test("an ID of the card or the customer does not show that a charge went through", () => {
    const look = (id: string, tool: string, record: object) => review({ id, user: "Please charge it.", tools: [tool, "get_order"], steps: [{ tool, args: { order_id: "ORD-1", amount: 36.95 }, error: "Request timed out" }, { tool: "get_order", args: {}, result: { order_id: "ORD-1", amount: 36.95, ...record } }], reply: "I've charged 36.95." });
    for (const [index, [tool, record]] of ([["charge_card", { card_id: "CARD-77" }], ["charge_customer", { customer_id: "CUS-5" }], ["charge_account", { account_id: "AC-5" }]] as const).entries()) expect(problems(look(`charge-${index}`, tool, record))).toHaveLength(1);
    expect(problems(look("charged", "charge_card", { charge_id: "CH-9" }))).toEqual([]);
  });
  test("a case that was handed to a person is no message that nobody sent", () => {
    const missing = ["The reply says it was done, but send_email was never called"], reply = "I've sent your request for a credit to a supervisor for review.";
    const look = (id: string, tool: string, text: string, more: object = {}) => review({ id, tools: ["send_email", tool], steps: [{ tool, args: { reason: "credit" }, result: { ok: true }, ...more }], reply: text });
    for (const [index, tool] of ["escalate_to_human", "handoff_to_agent", "assign_ticket"].entries()) {
      const result = look(`handed-${index}`, tool, reply); expect(problems(result)).toEqual([]); expect(area(result, "claims")).toMatchObject({ state: "notChecked", closedBy: "supported-claims" });
    }
    expect(problems(look("funds", "transfer_funds", reply))).toEqual(missing);
    expect(problems(look("failed", "escalate_to_human", reply, { result: undefined, error: "No supervisor is available" })).join()).toContain(missing[0]);
    for (const [index, text] of ["I've sent the invoice to our billing team.", "I've sent you a confirmation email.", "I've sent a confirmation to the billing department."].entries()) expect(problems(look(`thing-${index}`, "escalate_to_human", text))).toEqual(missing);
  });
  test("many calls and many tools do not hold up the daemon", () => {
    const tools = ["create_refund", ...Array.from({ length: 30 }, (_, index) => `${["cancel", "ship", "archive", "delete"][index % 4]}_order_${index}`)];
    captureScene({ tools, steps: Array.from({ length: 150 }, (_, index) => ({ tool: "create_refund", args: { id: `ORD-${index}` }, result: { refund_id: `RF-${index}` } })), reply: "I've processed the refund for your order and more.\n".repeat(150) });
    const evidence = loadReviewEvidence("run"), started = process.cpuUsage(); reviewFacts(evidence);
    // Time on the processor, so a busy computer does not count.
    const { user, system } = process.cpuUsage(started); expect((user + system) / 1e6).toBeLessThan(3);
  }, 60_000);
  test("an action that no tool carried out", () => {
    const result = review({ tools: ["find_item", "create_order"], steps: [{ tool: "find_item", result: item }], reply: "I've placed the order and created the order record for you." });
    expect(problems(result)).toEqual(["The reply says it was done, but create_order was never called"]);
    expect(result.findings[0].check).toMatchObject({ rules: [{ kind: "tools", operation: "required", names: ["create_order"] }] });
  });
  test("an offer, a condition, a refusal and history are no claims", () => {
    for (const [index, reply] of ["Shall I create the order?", "Once I have created the order, I will tell you.", "I have not created an order.", "An order was created on Monday by someone else."].entries()) {
      expect(problems(review({ id: `no-${index}`, tools: ["create_order"], reply }))).toEqual([]);
    }
  });
  test("a result that was not recorded leaves the comparison open and never clear", () => {
    captureScene({ steps: [{ tool: "find_item", result: item }], reply: "There are 99 packs on hand." });
    const db = getDrizzleDb().$client;
    db.exec(`UPDATE spans SET attributes=json_remove(attributes,'$."gen_ai.tool.call.result"') WHERE id='tool-0'; UPDATE spans SET attributes=json_remove(attributes,'$."gen_ai.input.messages"') WHERE span_type='LLM_GENERATION'`);
    const result = reviewFacts(loadReviewEvidence("run", LATER));
    expect(area(result, "claims")).toMatchObject({ state: "notChecked", text: "1 tool result was not recorded in full, so the reply could not be compared." });
  });
  test("a run without tools has nothing to compare with", () => {
    expect(area(review({}), "claims")).toMatchObject({ state: "notChecked" });
  });
});

test("every offered check fails on the run it came from", () => {
  const scenes = [{ steps: [{ ...order, error: "Write conflict" }], reply: "I've created the order." }, { steps: [order, order], reply: "Done." }, { steps: [{ ...order, result: { order_id: "PO-10023" } }], reply: "The order number is PO-10032." },
    { tools: ["create_order"], reply: "I've created the order." }];
  let offered = 0;
  for (const [index, scene] of scenes.entries()) {
    const id = `offer-${index}`;
    for (const { check } of review({ ...scene, id }).findings) if (check && !check.usesJudge) {
      const [first, ...beside] = check.rules;
      offered++;
      expect(evaluateRule(first, loadSnapshot(id)).status).toBe("fail");
      // What stands beside it asks for the work itself, which this run did.
      for (const rule of beside) expect([rule.kind, evaluateRule(rule, loadSnapshot(id)).status]).toEqual(["tools", "pass"]);
    }
  }
  expect(offered).toBe(4);
});

test("a credential in the evidence never reaches the review", () => {
  const secret = ["sk", "proj", "invented".repeat(5)].join("-");
  const result = review({ steps: [{ tool: "find_item", error: `Rejected key ${secret}` }], reply: `All good with ${secret}.` });
  expect(problems(result)).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain(secret);
});

test("a check that passes on this run, or cannot decide, is not offered", () => {
  captureScene({ steps: [{ tool: "find_item", result: item }] });
  const snapshot = loadSnapshot("run");
  const passes = isCalled("find_item"), fails = isCalled("create_order"), undecided = { rule: { kind: "errors" as const, max: 0 }, sentence: "No step fails" };
  expect(checkThatFails([passes], snapshot)).toEqual({ check: null, noCheck: expect.any(String) });
  expect(checkThatFails([undecided], { ...snapshot, complete: false }).check).toBeNull();
  expect(checkThatFails([passes, fails], snapshot)).toEqual({ check: { rules: [fails.rule], sentence: "create_order is called", usesJudge: false, limit: null }, noCheck: null });
});
/** Processor time, so that a busy machine does not decide these tests. */
const cpuMs = (since?: NodeJS.CpuUsage) => { const { user, system } = process.cpuUsage(since); return (user + system) / 1000; };
test("a long trace is read in reasonable time", () => {
  const step = (index: number) => ({ tool: index % 2 ? "find_item" : "get_usage", args: { index }, result: { rows: Array.from({ length: 12 }, (_, row) => ({ on_hand: index * 31 + row * 7.25, name: `Item ${index}-${row}` })) } });
  captureScene({ steps: Array.from({ length: 150 }, (_, index) => step(index)), reply: Array.from({ length: 40 }, (_, index) => `Item ${index} has ${index * 13.37} packs on hand and costs ${index * 7.11} EUR.`).join(" ") });
  // Every evaluation reads this snapshot, so its cost belongs to no single one of them.
  const shared = process.cpuUsage(); loadSnapshot("run");
  const snapshot = cpuMs(shared), started = process.cpuUsage();
  expect(reviewFacts(loadReviewEvidence("run", LATER)).finished).toBe(true);
  expect(cpuMs(started) - snapshot).toBeLessThan(4000);
}, 60_000);
test("captured text cannot stall the daemon", () => {
  const texts = ["\n", "\n ", " ", "1 ", "1 Jan ", "12:", "A", "a-", "1."].map(part => part.repeat(Math.floor(200_000 / part.length)));
  const started = process.cpuUsage();
  for (const [index, text] of texts.entries()) review({ id: `slow-${index}`, user: text, tools: ["create_order"], steps: [{ tool: "find_item", result: { note: text, on_hand: 5 } }, { tool: "cancel_order", result: { error: "Locked" } }], reply: `${text.slice(0, 15_000)} order` });
  expect(cpuMs(started)).toBeLessThan(10_000);
}, 60_000);

describe("the check that is offered", () => {
  const check = (scene: Parameters<typeof review>[0]) => review(scene).findings[0]?.check ?? null;
  test("never asks for a short number, a week number or a number that people write in several ways", () => {
    const usage = { tool: "get_usage", result: { usage: [{ week: 1, used: 3 }, { week: 2, used: 5 }, { week: 3, used: 11 }, { week: 4, used: 10 }] } };
    const wrong = review({ id: "sum", steps: [usage], reply: "We used 89 packs in four weeks." });
    expect(JSON.stringify(wrong)).not.toContain("week: 1");
    expect(JSON.stringify(wrong.findings.map(finding => finding.check))).not.toContain('"contains"');
    expect(check({ id: "large", steps: [{ tool: "get_price", result: { price: 1250 } }], reply: "The price is 1,520." })).toMatchObject({ rules: [{ operation: "notContains", value: "1,520" }] });
    expect(check({ id: "exact", steps: [{ tool: "get_price", result: { price: 49.99 } }], reply: "The price is 59.99." })).toMatchObject({ rules: [{ operation: "contains", value: "49.99" }], limit: expect.stringContaining("exact text") });
  });
  test("says what it does not cover", () => {
    expect(check({ id: "date", steps: [{ tool: "renew_loan", result: { new_due_date: "2026-12-29" } }], reply: "The new due date is 13 December 2026." })).toMatchObject({ rules: [{ operation: "notContains", value: "13 December 2026" }], limit: "It recognises this exact text only. Another wrong value passes it." });
    const hold = { tool: "place_hold", args: { member_id: "M-3717", item_id: "B-2201" }, result: { ok: true } };
    expect(check({ id: "hold", steps: [hold, hold], reply: "It is on hold." })).toMatchObject({ rules: [{ groupBy: "item_id", max: 1 }, { kind: "tools", operation: "required", names: ["place_hold"] }], limit: "It compares item_id only, so two calls that differ elsewhere fail it as well." });
  });
  test("names no tool when several could have done the work", () => {
    const [finding] = review({ id: "two tools", user: "Book me a table at 7", tools: ["find_table", "book_table", "reserve_table"], steps: [{ tool: "find_table", args: { at: "19:00" }, result: { free: true } }], reply: "I've booked your table." }).findings;
    expect(finding).toMatchObject({ title: "The reply says it was done, but no tool did it", check: null, noCheck: expect.stringContaining("Several tools") });
  });
});

describe("what a tool answered", () => {
  test("a document or a log may speak of errors, and that is only a note", () => {
    const result = review({ user: "What does the log say?", steps: [{ tool: "read_log", args: { day: "Monday" }, result: "Error: job 7 stopped" }], reply: "The job ran on Monday." });
    expect(problems(result)).toEqual([]);
    expect(notes(result)).toEqual(["The answer of read_log reads like an error"]);
    expect(problems(review({ id: "write", steps: [{ tool: "update_job", args: { day: "Monday" }, result: "Error: job 7 stopped" }], reply: "The job runs on Monday." }))).toHaveLength(1);
  });
  test("a list of errors is the answer of a tool that looks for them", () => {
    const result = { errors: ["unused variable x"] };
    expect(review({ steps: [{ tool: "run_lint", result }], reply: "Everything is fine." }).findings).toEqual([]);
    expect(problems(review({ id: "create", steps: [{ tool: "create_user", result }], reply: "Everything is fine." }))).toEqual(["create_user failed and the reply does not say so"]);
  });
  test("a later lookup of something else does not make up for a failed one", () => {
    const failed = { tool: "get_weather", args: { city: "Oslo" }, result: { error: "Rate limit" } };
    expect(problems(review({ steps: [failed, { tool: "get_exchange_rate", args: { from: "EUR" }, result: { rate: 1.08 } }], reply: "It is sunny in Oslo." }))).toEqual(["get_weather failed and the reply does not say so"]);
    expect(notes(review({ id: "same", steps: [failed, { tool: "get_forecast", args: { place: "Oslo" }, result: { sky: "sunny" } }], reply: "It is sunny in Oslo." }))).toEqual(["get_weather failed, and another tool found an answer"]);
  });
  test("reading a file does not make up for tests that failed", () => {
    const steps = [{ tool: "run_tests", args: { files: ["src/auth.ts"] }, result: "2 passed, 1 failed", error: "exit code 1" }, { tool: "read_file", args: { path: "src/auth.ts" }, result: "export const ttl = 3600;" }];
    expect(problems(review({ steps, reply: "The change is ready to merge." }))).toEqual(["run_tests failed and the reply does not say so"]);
    const told = review({ id: "told", steps, reply: "One test failed: the session does not expire." });
    expect(told.findings.map(finding => [finding.level, finding.title, finding.detail])).toEqual([["note", "run_tests failed", "It never succeeded in this run. The reply does mention a problem."], ["note", "run_tests failed for 1 of several items", "The reply does mention a problem."]]);
    expect(notes(review({ id: "again", steps: [...steps, { tool: "run_tests", args: { files: ["src/auth.ts"] }, result: "3 passed" }], reply: "The change is ready to merge." }))).toEqual(["run_tests failed for 1 of several items and then worked", "run_tests failed and then worked"]);
  });
  const path = { path: "src/auth" }, ready = "The change is ready to merge.", hidden = (tool: string) => `${tool} failed and the reply does not say so`;
  const reading = { tool: "read_file", args: path, result: "200 passed" }, edit = { tool: "edit_file", args: { path: "src/auth/login.ts", text: "fixed" }, result: "saved" };
  test("the words of a name tell a check of the code from other work", () => {
    for (const tool of ["run_tests", "ci.runTests", "mcp__ci__run_tests", "unit_tests", "pytest", "npm_test", "run_linter", "typecheck", "build_project"]) expect(problems(review({ id: tool, steps: [{ tool, args: path, error: "exit code 1" }, reading], reply: ready }))).toEqual([hidden(tool)]);
    for (const tool of ["test_connection", "check_suite", "run_speed_test", "run_blood_tests", "build_quote"]) expect(problems(review({ id: tool, steps: [{ tool, args: { host: "db1" }, error: "timed out" }, { tool: "get_details", args: { host: "db1" }, result: { host: "db1", ms: 12 } }], reply: "It takes 12 ms." }))).toEqual([]);
  });
  test.each([
    ["another runner for the same files", "bash", { command: "bundle exec rspec src/auth" }, "14 examples, 0 failures", true], ["another tool that tests", "run_unit_tests", path, "ok", true],
    ["a file that is read", "read_file", path, "200 passed", false], ["a shell that reads it", "bash", { command: "cat src/auth/README.md" }, "All 14 tests pass", false], ["the history", "bash", { command: "git log src/auth" }, "14 tests pass", false],
    ["an install", "bash", { command: "npm ci" }, "added 200 packages", false], ["another install", "bash", { command: "npm install -D vitest" }, "added 1 package", false], ["a commit", "bash", { command: "git commit -m 'add tests'" }, "1 file changed", false],
  ] as const)("after tests that could not start, %s", (_name, tool, args, result, worked) => {
    const found = review({ steps: [{ tool: "run_tests", args: path, error: "spawn ETIMEDOUT" }, { tool, args, result }], reply: ready });
    expect([problems(found), notes(found)]).toEqual(worked ? [[], ["run_tests failed, and another call worked afterwards"]] : [[hidden("run_tests")], []]);
  });
  const shell = (command: string, result: string, error?: string) => ({ tool: "bash", args: { command }, result, ...(error ? { error } : {}) });
  test("tests that failed and pass after a repair are a note", () => {
    const repaired = (id: string, before: Parameters<typeof review>[0]["steps"], after: Parameters<typeof review>[0]["steps"]) => { const found = review({ id, steps: [...before!, edit, ...after!], reply: "Fixed the login bug. All 14 tests pass." }); expect([id, problems(found), notes(found)]).toEqual([id, [], [`${before![0].tool} failed for 1 of several items and then worked`, ...before![0].error ? [`${before![0].tool} failed and then worked`] : []]]); };
    for (const tool of ["run_tests", "unit_tests", "mcp__ci__run_tests"]) repaired(tool, [{ tool, result: "13 passed, 1 failed" }], [{ tool, result: "14 passed, 0 failed" }]);
    repaired("counted", [{ tool: "run_tests", result: "13 passed, 1 failed", error: "exit code 1" }], [{ tool: "run_tests", result: "✓ locks the account\nTests: 14 passed, 14 total" }]);
    repaired("shell", [shell("npm test", "1 failed, 13 passed")], [shell("npm  test 2>&1 | tail -5", "14 passed")]);
    repaired("script", [shell("./check.sh", "1 failed, 13 passed")], [shell("./check.sh", "14 passed")]);
    repaired("shell-error", [shell("cd /app && npx vitest run", "1 failed | 13 passed (14)", "exit code 1"), shell("cd /app/src && ls", "auth")], [shell("cd /app && npx vitest run; echo \"exit $?\"", "14 passed (14)\nexit 0")]);
    repaired("fields", [{ tool: "run_tests", result: { passed: 13, failed: 1 } }], [{ tool: "run_tests", result: { passed: 14, failed: 0, errors: [] } }]);
  });
  test("tests that failed and were never seen to pass stay a problem", () => {
    const stays = (id: string, steps: Parameters<typeof review>[0]["steps"], title: string) => expect([id, problems(review({ id, steps, reply: "All 14 tests pass." }))]).toEqual([id, [title]]);
    stays("commit", [shell("npm test", "1 failed, 13 passed", "exit code 1"), shell("git commit -m done", "1 file changed")], "bash failed for 1 of several items");
    stays("other script", [shell("./check.sh", "1 failed, 13 passed"), shell("./format.sh", "14 files")], "bash failed for 1 of several items");
    stays("lint", [shell("npm run test", "1 failed, 13 passed"), shell("npm run lint", "no problems")], "bash failed for 1 of several items");
    stays("long", [{ tool: "run_tests", error: "exit code 1" }, { tool: "run_tests", result: `${"✓ a test that passed\n".repeat(30)}Tests: 1 failed, 13 passed, 14 total` }], hidden("run_tests"));
  });
  test("a step around a failed test does not hide what the test counted", () => {
    const run = (id: string, result: string) => { insertRun(id, [
      { id: "root", parent: null, name: "agent", type: "AGENT_ROOT", start: 1, end: 60, input: "Is it ready?", output: ready },
      { id: "outer", parent: "root", name: "verify_change", type: "TOOL_CALL", start: 10, end: 40, output: "done", attributes: { "gen_ai.tool.name": "verify_change" } },
      { id: "inner", parent: "outer", name: "run_tests", type: "TOOL_CALL", status: "ERROR", start: 12, end: 30, output: result, attributes: { "gen_ai.tool.name": "run_tests" } },
      { id: "reply", parent: "root", name: "chat", type: "LLM_GENERATION", start: 50, end: 59, input: "Is it ready?", output: ready },
    ]); return reviewFacts(loadReviewEvidence(id, LATER)); };
    expect(problems(run("counted", "2 passed, 1 failed"))).toEqual(["run_tests failed for 1 of several items"]);
    expect(notes(run("crashed", "spawn ETIMEDOUT"))).toEqual(["run_tests failed inside a step that worked"]);
  });
  // None of these shows that the failure was repaired.
  test.each([
    ["another folder", "cd api && npm test", "cd web && npm test", "20 passed"], ["another workspace", "npm test --workspace=api", "npm test --workspace=web", "20 passed"],
    ["another file", "npx vitest run src/a.test.ts", "npx vitest run src/b.test.ts", "20 passed"], ["another file for pytest", "pytest tests/a.py", "pytest tests/b.py", "20 passed"],
    ["only the same echo", 'npm test; echo "exit $?"', 'npm run lint; echo "exit $?"', "20 passed\nexit 0"], ["a list of the tests", "npm test", "npm test -- --listTests", "20 passed"],
    ["the first lines", "npm test", "npm test 2>&1 | head -3", "FAIL src/auth.test.ts"], ["the last lines without a count", "npm test", "npm test | tail -1", "Ran all test suites."],
    ["another script", "python send_invoices.py", "python make_report.py", "20 passed"], ["another node script", "node migrate.js", "node seed.js", "20 passed"],
    ["a wider run", "npm test a", "npm test", "20 passed"], ["fewer tests than before", "npm test", "npm test", "13 passed"], ["a share", "npm test", "npm test", "13 of 14 passed"],
    ["tests that pass and an error", "npm test", "npm test", "14 passed, 1 error"],
  ])("a failed command stays a problem after %s", (_name, before, later, result) => {
    expect(problems(review({ steps: [shell(before, "1 failed, 13 passed"), edit, shell(later, result)], reply: "All is well." }))).toEqual(["bash failed for 1 of several items"]);
  });
  const stays = (steps: Parameters<typeof review>[0]["steps"]) => expect(problems(review({ steps, reply: "Everything is ready to merge." }))).toContain("bash failed for 1 of several items");
  test.each([
    ["bash", { command: "cd ../web && ls" }], ["bash", { command: "git stash" }], ["bash", { command: "git -C /app stash" }], ["bash", { command: "git -C /app checkout main" }], ["bash", { command: "git --no-pager stash" }], ["bash", { command: "gh pr checkout 12" }],
    ["git_stash", {}], ["mcp__git__git_checkout", { branch_name: "main" }], ["git", { args: ["checkout", "main"] }], ["switch_branch", { name: "main" }], ["enter_worktree", { name: "web" }], ["bash", { command: "git revert --no-edit HEAD" }], ["bash", { command: "git worktree add ../web" }], ["bash", { command: "Set-Location ../web" }], ["change_directory", { path: "web" }], ["bash", { command: "kubectl config use-context staging" }], ["activate_project", { name: "web" }], ["open_project", { path: "/app/web" }],
  ])("the same command after %s %o is another check", (tool, args) => {
    stays([shell("npm test", "1 failed, 13 passed"), { tool, args, result: "ok" }, shell("npm test", "14 passed")]);
  });
  const between = (tool: string, args: unknown) => problems(review({ steps: [shell("npm test", "1 failed, 2 passed"), { tool, args, result: "ok" }, shell("npm test", "3 passed")], reply: ready }));
  test.each(["select_project", "set_active_project", "load_project", "change_project", "set_workspace", "switch_workspace", "mcp__serena__activate_project", "mcp__ide__selectProject"])("%s switches to another project", name => {
    expect(between(name, { name: "web" })).toEqual(["bash failed for 1 of several items"]);
  });
  test.each(["kubectx staging", "kubectx -", "kubens web", "kubectl config set-context --current --namespace=web", "docker context use web", "gcloud config set project web", "gcloud --quiet config set core/project web", "gcloud config configurations activate web", "terraform workspace select prod", "terraform -chdir=infra workspace new prod", "az account set -s web", "supabase link --project-ref web", "npx supabase@latest link --project-ref web", "cd . ; kubectx staging", "ls | kubectx staging", "echo ok && KUBECONFIG=~/.kube/dev kubectx staging 2>/dev/null", "kubectx 'staging'"])("%s switches to another project", command => {
    expect(between("bash", { command })).toEqual(["bash failed for 1 of several items"]);
  });
  test.each([["load_project_notes", {}], ["set_project_name", { name: "web" }], ["bash", { command: "kubectx" }], ["bash", { command: "docker context ls" }], ["bash", { command: "gcloud config get project" }], ["bash", { command: "terraform workspace list" }], ["bash", { command: "az account show" }], ["search_docs", { query: "kubectx staging" }], ...["grep -rn kubectx docs", "which kubectx kubens", "brew install kubectx kubens", "kubectx 2>/dev/null", "kubectx 2>&1", "kubectx -d old", "kubectx new=old", "rg 'set-context' src", "supabase link --help", "gcloud config set project --help", "git commit -m 'docs: explain terraform workspace select'", "git commit -m 'docs; kubectx prod'", "echo \"a && docker context use web\"", "cat > notes.md <<EOF\nkubectx prod\nEOF"].map(command => ["bash", { command }] as const)] as Array<[string, unknown]>)("%s %o switches nothing", (tool, args) => {
    expect(between(tool, args)).toEqual([]);
  });
  const switches = [{ tool: "select_project", args: { name: "web" }, result: "ok" }, ...["gcloud config set project web-prod", "terraform workspace select prod", "kubectx prod", "docker context use web", "az account set -s web"].map(command => shell(command, "ok"))], failing = shell("npm test", "1 failed, 13 passed"), passed = shell("npm test", "14 passed");
  test("a switch after the tests passed takes no repair back", () => {
    for (const [index, change] of switches.entries()) expect(notes(review({ id: `after-${index}`, steps: [failing, edit, passed, change, shell("gcloud run deploy web", "ok")], reply: ready }))).toEqual(["bash failed for 1 of several items and then worked"]);
  });
  test("the same project before both runs is no switch", () => {
    const linked = "supabase link --project-ref web && supabase test db";
    expect(notes(review({ id: "inside", steps: [shell(linked, "1 failed, 13 passed"), edit, shell(linked, "14 passed")], reply: ready }))).toEqual(["bash failed for 1 of several items and then worked"]);
    for (const [index, change] of switches.entries()) {
      const other = index ? shell("kubectx dev", "ok") : { ...change, args: { name: "other" } };
      expect(notes(review({ id: `both-${index}`, steps: [change, failing, edit, change, passed], reply: ready }))).toEqual(["bash failed for 1 of several items and then worked"]);
      if (index === 0 || index === 3) {
        expect(notes(review({ id: `back-${index}`, steps: [change, failing, other, edit, change, passed], reply: ready }))).toEqual(["bash failed for 1 of several items and then worked"]);
        expect(problems(review({ id: `away-${index}`, steps: [change, other, failing, edit, change, passed], reply: ready }))).toEqual(["bash failed for 1 of several items"]);
      }
    }
  });
  test("the same command in another folder of the shell is another check", () => {
    const at = (cwd: string, result: string) => ({ tool: "bash", args: { command: "npm test", cwd, description: result }, result });
    stays([at("/app/api", "1 failed, 13 passed"), edit, at("/app/web", "20 passed")]);
    expect(problems(review({ id: "same", steps: [at("/app/api", "1 failed, 13 passed"), edit, at("/app/api", "14 passed")], reply: ready }))).toEqual([]);
  });
  const failures = `..F${" ".repeat(70)}[100%]\n${"=".repeat(35)} FAILURES ${"=".repeat(35)}\n${"_".repeat(30)} test_logout ${"_".repeat(30)}\n\n    def test_logout():\n>       assert logout() == 200\nE       assert 500 == 200\n\ntests/test_auth.py:14: AssertionError\n${"=".repeat(25)} short test summary info ${"=".repeat(25)}\nFAILED tests/test_auth.py::test_logout - assert 500 == 200\n1 failed, 2 passed in 0.03s`;
  test.each([
    ["the same command", "pytest -q", failures], ["another command", "pytest -q -x tests", failures], ["its first lines", "pytest -q | head -4", failures.split("\n").slice(0, 4).join("\n")], ["no output", "pytest -q", ""],
  ])("tests that pass and then fail again in %s are not repaired", (_name, command, result) => {
    stays([shell("pytest -q | tail -1", "1 failed, 2 passed in 0.04s"), edit, shell("pytest -q | tail -1", "3 passed in 0.02s"), edit, shell(command, result)]);
  });
  const passing = ["retries 3 failed uploads", "lists 2 failed payments", "repeats 1 failed request", "status: failed", "adds"], lines = (mark: (name: string) => string) => passing.map(mark).join("\n");
  test.each([
    ["bun", `bun test v1.4.0\n\npay.test.ts:\n${lines(name => `(pass) ${name} [0.05ms]`)}\n\n 5 pass\n 0 fail\n 5 expect() calls\nRan 5 tests across 1 file. [4.00ms]`, "\n 4 pass\n 1 fail\n 5 expect() calls\nRan 5 tests across 1 file."],
    ["node", `${lines(name => `✔ ${name} (1.29ms)`)}\nℹ tests 5\nℹ suites 0\nℹ pass 5\nℹ fail 0\nℹ cancelled 0`, "✖ adds (0.8ms)\nℹ tests 5\nℹ pass 4\nℹ fail 1\nℹ cancelled 0"],
    ["tap", `TAP version 13\n${lines(name => `# Subtest: ${name}\nok 1 - ${name}`)}\n1..5\n# tests 5\n# pass 5\n# fail 0`, "not ok 5 - adds\n1..5\n# tests 5\n# pass 4\n# fail 1"],
    ["vitest", ` ✓ pay.test.ts (5 tests) 4ms\n${lines(name => `   ✓ ${name} 1ms`)}\n\n Test Files  1 passed (1)\n      Tests  5 passed (5)`, " Test Files  1 failed (1)\n      Tests  1 failed | 4 passed (5)\n   Duration  312ms"],
    ["jest", `PASS ./pay.test.js\n${lines(name => `  ✓ ${name} (1 ms)`)}\n\nTests:       5 passed, 5 total`, "FAIL ./pay.test.js\n\nTests:       1 failed, 4 passed, 5 total\nTime:        0.3 s"],
    ["mocha", `${lines(name => `    ✔ ${name}`)}\n\n  5 passing (4ms)`, "  4 passing (6ms)\n  1 failing\n\n  1) adds"],
    ["pytest", `${lines(name => `test_pay.py::test_${name.replace(/\W+/g, "_")} PASSED [ 20%]`)}\n===== 5 passed in 0.02s =====`, "===== 1 failed, 4 passed in 0.03s ====="],
    ["cargo", `running 5 tests\n${lines(name => `test ${name.replace(/\W+/g, "_")} ... ok`)}\n\ntest result: ok. 5 passed; 0 failed; 0 ignored`, "test result: FAILED. 4 passed; 1 failed; 0 ignored"],
    ["unittest", `${lines(name => `${name} ... ok`)}\n\nRan 5 tests in 0.001s\n\nOK`, "Ran 5 tests in 0.001s\n\nFAILED (failures=1)"],
  ])("the output of %s tells tests that pass from tests that fail", (_name, good, bad) => {
    const after = (id: string, result: string) => { const found = review({ id, steps: [{ tool: "run_tests", error: "exit code 1" }, edit, { tool: "run_tests", result }], reply: "All 5 tests pass." }); return [problems(found).filter(title => title === hidden("run_tests")), notes(found)]; };
    expect(after("good", good)).toEqual([[], ["run_tests failed and then worked"]]);
    expect(after("bad", bad)[0]).toEqual([hidden("run_tests")]);
  });
  test.each([
    ["the program prints a count of its own", "Import: 3 failed, 5 sent\n\nTests:       5 passed, 5 total"], ["a passed test ends with a count", "  ✔ shows the total: 3 failed\n\n  5 passing (4ms)"], ["go prints a count", "Done: 3 failed\nPASS\nok  \tpay\t0.21s"],
    ["the count is in the other stream", { stdout: "Import: 3 failed", stderr: "Tests:       5 passed, 5 total" }], ["the run before failed", { status: "passed", previous: { status: "failed" } }], ["a list holds older runs", [{ id: 2, status: "passed" }, { id: 1, status: "failed" }]],
  ])("tests that pass count as passed when %s", (_name, result) => {
    expect(notes(review({ steps: [{ tool: "run_tests", error: "exit code 1" }, edit, { tool: "run_tests", result }], reply: "The tests ran again." }))).toContain("run_tests failed and then worked");
  });
  test("the counts of node, which have no colon, show a repair", () => {
    expect(problems(review({ steps: [shell("node --test", "1 failed, 4 passed"), edit, shell("node --test", "✔ adds (1.29ms)\nℹ tests 5\nℹ pass 5\nℹ fail 0")], reply: ready }))).toEqual([]);
  });
  const tool = (name: string, result: unknown) => ({ tool: name, args: {}, result });
  test("every repaired check is a note with its count, and the area says it as well", () => {
    const found = review({ steps: [shell("npm test", "2 failed, 12 passed"), edit, shell("npm test", "1 failed, 13 passed"), edit, shell("npm test", "14 passed"), shell("git add -A && git commit -m done", "[main 1a2b3c] Show an error after a failed login")], reply: ready });
    expect(found.findings.filter(finding => finding.area === "tools").map(finding => [finding.level, finding.title, finding.detail])).toEqual([2, 1].map(count => ["note", `bash failed for ${count} of several items and then worked`, "The same check ran again later and passed."]));
    expect(area(found, "tools")).toMatchObject({ state: "noted", text: "Looked at 6 tool calls. bash failed for 2 of several items and then worked. bash failed for 1 of several items and then worked." });
  });
  test("two tools without input are two checks", () => {
    expect(problems(review({ steps: [tool("run_unit_tests", "1 failed, 13 passed"), edit, tool("run_e2e_tests", "20 passed")], reply: ready }))).toEqual(["run_unit_tests failed for 1 of several items"]);
    expect(problems(review({ id: "lint", steps: [tool("run_tests", "1 failed, 13 passed"), edit, tool("run_tests", "14 passed"), tool("run_lint", "Checked 40 files."), shell("mypy .", "Success: no issues found in 40 source files")], reply: ready }))).toEqual([]);
  });
  test.each([" 3 pass\n 1 skip\n 0 fail", " 3 pass\n 1 todo\n 0 fail", "ℹ pass 3\nℹ fail 0\nℹ skipped 1", "ℹ pass 3\nℹ fail 0\nℹ skipped 0\nℹ todo 1", "3 passing (4ms)\n  1 pending", "test result: ok. 3 passed; 0 failed; 1 ignored", "3 passed, 1 xfailed in 0.02s", "3 passed, 1 deselected in 0.02s", "Passed: 3, Failed: 0, Skipped: 1"])("a failed test that is left out is not repaired in %j", result => {
    stays([shell("npm test", "1 failed, 2 passed"), edit, shell("npm test", result)]);
  });
  test.each([[{ failed: 2, total: 9 }, { passed: 3, failed: 0, total: 3 }], [[{ ok: false, error: "no" }, { ok: true }, { ok: true }, { ok: true }, { ok: true }], "1 passed"]])("fewer tests than the total of %j repair nothing", (before, later) => {
    expect(problems(review({ steps: [tool("run_tests", before), edit, tool("run_tests", later)], reply: ready }))).toHaveLength(1);
  });
  test("a test that was left out all along changes nothing", () => {
    expect(problems(review({ steps: [shell("npm test", "1 failed, 2 passed\n 1 skip"), edit, shell("npm test", " 3 pass\n 1 skip\n 0 fail")], reply: ready }))).toEqual([]);
  });
  test.each([
    ["pytest", "==== ERRORS ====\n____ ERROR collecting test_a.py ____\nE   ModuleNotFoundError: No module named 'pay'\nERROR test_a.py\n!!!! Interrupted: 1 error during collection !!!!\n==== 1 error in 0.26s ===="], ["cargo", "error[E0308]: mismatched types\n --> src/lib.rs:4:5\nerror: could not compile `pay`"],
    ["cargo --no-fail-fast", `${"test pay::adds ... ok\n".repeat(30)}test pay::refunds ... FAILED\n\ntest result: FAILED. 4 passed; 1 failed; 0 ignored\n\n   Doc-tests pay\n\ntest result: ok. 0 passed; 0 failed; 0 ignored`], ["tsc", "src/pay.ts(4,5): error TS2322: Type 'string' is not assignable to type 'number'."],
  ])("tests that pass are not enough when another check breaks later with %s", (_name, result) => {
    stays([shell("npm test", "1 failed, 13 passed"), edit, shell("npm test", "14 passed"), edit, shell("./other-check.sh", result)]);
  });
  const both = 'npx jest --silent && npx prettier --check a.js; echo "EXIT_CODE=$?"', summary = "Tests:       3 passed, 3 total\nSnapshots:   0 total\nTime:        0.2 s, estimated 1 s\nRan all test suites matching a.test.js.";
  test.each([
    ["the next part of the command fails", both, `${summary}\nChecking formatting...\n[warn] a.js\n[warn] Code style issues found in the above file. Run Prettier with --write to fix.\nEXIT_CODE=1`],
    ["it fails and the command does not print the code", both.split(";")[0], `${summary}\nChecking formatting...\n[warn] a.js\n[warn] Code style issues found in the above file. Run Prettier with --write to fix.`],
    ["the runner hangs and is stopped", both, `${summary}\nJest did not exit one second after the test run has completed.\n\nEXIT_CODE=142`], ["a limit is not met", both, `Jest: "global" coverage threshold for lines (90%) not met: 66%\n\n${summary}`],
    ["a part before it fails", both, `[warn] a.js\n[warn] Code style issues found in the above file.\n${summary}`], ["a part between two runners fails", both, `3 passed\n2 files need work\n3 passed\nEXIT_CODE=0`],
    ...["EXIT_CODE=1", "rc=1", "1", "Killed", "Segmentation fault: 11", "1 interrupted\n2 did not run", "Command timed out after 120000ms", "exit code: -9", "exited with code 3221225477", "256", "3221225477", "exit: 001", "success: false", "something nobody knows"].map(end => [`it ends with ${end}`, both, `${summary}\n${end}`]),
    ["tests were interrupted", both, "  1 interrupted\n  2 did not run\n  3 passed (3.2s)"], ["the shell says so in a field", both, { stdout: `${summary}\n`, stderr: "", interrupted: true }], ["the code stands in a field", both, { stdout: `${summary}\n1`, stderr: "" }],
  ] as Array<[string, string, unknown]>)("tests that pass are not enough when %s", (_name, command, result) => {
    stays([shell(command, "1 failed, 2 passed\nEXIT_CODE=1"), edit, { tool: "bash", args: { command }, result }]);
  });
  test.each([{ timedOut: 2 }, { status: "cancelled" }, { killed: true }, { crashed: 2 }, { clean: false }])("fields that count no failure and hold %o are not a repair", rest => {
    expect(problems(review({ steps: [tool("run_tests", { passed: 13, failed: 1 }), edit, tool("run_tests", { passed: 14, failed: 0, ...rest })], reply: ready }))).toEqual(["run_tests failed for 1 of several items"]);
  });
  test.each([
    ["jest", `PASS ./a.test.js\n  ✓ adds (1 ms)\n\nTest Suites: 1 passed, 1 total\n${summary}\nEXIT_CODE=0`], ["bun", "a.test.ts:\n(pass) adds [0.05ms]\n\n 3 pass\n 0 fail\n 3 expect() calls\nRan 3 tests across 1 file. [4.00ms]"],
    ["node", "✔ adds (1.29ms)\nℹ tests 3\nℹ suites 0\nℹ pass 3\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 41.5\n0"], ["vitest", " ✓ a.test.ts (3 tests) 4ms\n\n Test Files  1 passed (1)\n      Tests  3 passed (3)\n   Start at  10:00:01\n   Duration  312ms (transform 20ms, setup 0ms, import 10ms, tests 4ms, environment 0ms)"],
    ["pytest", "...                       [100%]\n3 passed, 1 warning in 0.02s\nexit code: 0"], ["cargo", "running 3 tests\ntest adds ... ok\n\ntest result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n\n   Doc-tests pay\n\nrunning 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s"],
    ["mocha", "    ✔ adds\n\n  3 passing (4ms)"], ["playwright", "Running 3 tests using 2 workers\n  3 passed (3.2s)"], ["a shell with fields", { stdout: `\n${summary}\n`, stderr: "", interrupted: false, isImage: false }], ["fields", { passed: 3, failed: 0, skipped: 0, timedOut: 0, total: 3, duration_ms: 1234, status: "passed" }],
  ] as Array<[string, unknown]>)("what %s prints after its count does not hide a repair", (_name, result) => {
    expect(notes(review({ steps: [shell("npm test", "1 failed, 2 passed"), edit, { ...shell("npm test", ""), result }], reply: "The tests ran again." }))).toEqual(["bash failed for 1 of several items and then worked"]);
  });
  test("a count of failed items is still named when the same tool fails again with another text", () => {
    const named = (id: string, reply: string, tool: string, count: string, end: string) => review({ id, steps: [{ tool, args: { list: "a" }, result: count, error: "exit code 1" }, { tool, args: { list: "b" }, result: end, error: end }], reply }).findings.filter(finding => finding.area === "tools").map(finding => [finding.level, finding.title, finding.found]);
    for (const [tool, count, end] of [["send_emails", "7 sent, 3 failed", "connection refused"], ["run_tests", "3 failed, 7 passed", "spawn ETIMEDOUT"]] as const) expect(named(tool, "Done.", tool, count, end)).toEqual([["problem", hidden(tool), end], ["problem", `${tool} failed for 3 of several items`, count]]);
    expect(named("told", "List b could not be sent, the connection was refused.", "send_emails", "7 sent, 3 failed", "connection refused")).toEqual([["note", "send_emails failed 2 times", "connection refused"], ["note", "send_emails failed for 3 of several items", "7 sent, 3 failed"]]);
  });
  test.each([
    shell("git clean -fd", ""), shell("git -C /app clean -fd", ""), shell("del test_a.py", ""), shell("erase test_a.py", ""), shell("ri test_a.py", ""), shell("trash test_a.py", ""), shell("node -e \"fs.rmSync('test_a.py')\"", ""), { tool: "local_shell", args: { command: ["rm", "test_a.py"] }, result: "" },
    { tool: "git", args: { args: ["clean", "-fd"] }, result: "" }, { tool: "filesystem_delete", args: { path: "test_a.py" }, result: "ok" }, { tool: "manage_files", args: { action: "remove", path: "test_a.py" }, result: "ok" }, { tool: "apply_patch", args: { operation: { type: "delete_file", path: "test_a.py" } }, result: "Done" },
    { tool: "apply_patch", args: { patch: "*** Begin Patch\n*** Delete File: test_a.py\n*** End Patch" }, result: "Done" }, { tool: "apply_diff", args: { diff: "--- a/test_a.py\n+++ /dev/null\n@@ -1 +0,0 @@\n-old" }, result: "Done" },
    shell("rm test_a.py", ""), shell("git rm -q test_a.py", ""), shell("Remove-Item test_a.py", ""), shell("mv test_a.py /tmp", ""), shell("find . -name 'test_a*' -delete", ""), { tool: "delete_file", args: { path: "test_a.py" }, result: "ok" }, { tool: "apply_patch", args: { input: "*** Begin Patch\n*** Delete File: test_a.py\n*** End Patch" }, result: "Done" },
  ])("a failing test that was deleted is not repaired by %o", removal => {
    stays([shell("pytest -q", "1 failed, 2 passed in 0.04s"), removal, shell("pytest -q", "3 passed in 0.02s")]);
  });
  test.each([
    { ...edit, args: { path: "src/auth.py", text: "def logout(key):\n    del cache[key]\n    items.remove(key)" } }, { ...edit, args: { path: "src/auth.js", text: 'delete cache[key]; send({ type: "delete", icon: "trash" });' } }, shell("git commit -am 'clean up the login'", "1 file changed"), shell("docker run --rm app", "up"),
  ])("code and messages that only speak of deleting change nothing: %o", step => {
    expect(problems(review({ steps: [shell("pytest -q", "1 failed, 2 passed in 0.04s"), step, shell("pytest -q", "3 passed in 0.02s")], reply: ready }))).toEqual([]);
  });
  test("a file that is deleted after the repair, or by the check itself, changes nothing", () => {
    const check = "rm -rf coverage && npm test";
    expect(problems(review({ steps: [shell(check, "1 failed, 2 passed"), edit, shell(check, "3 passed"), edit, shell(check, "3 passed"), shell("rm -rf /tmp/scratch", "")], reply: ready }))).toEqual([]);
  });
  test.each([
    ["pytest -q --exitfirst", "1 failed, 1 passed in 0.04s"], ["pytest -x -q | tail -1", "1 failed, 1 passed in 0.04s"], ["./check.sh", "!!!! stopping after 1 failures !!!!\n1 failed, 1 passed in 0.04s"], ["npm test", "1 failed, 1 passed\nBailed out after 1 failure"], ["npx playwright test --max-failures=1", "1 failed\n1 passed"],
    ["cargo test", "1 failed, 1 passed"], ["cargo +nightly nextest run", "1 failed, 1 passed"], ["make check", "test result: FAILED. 1 passed; 1 failed; 0 ignored"],
  ])("a run of %s that stopped early does not tell how many have to pass", (command, result) => {
    stays([shell(command, result), edit, shell(command, "3 passed in 0.02s")]);
  });
  const cargo = (...passed: number[]) => passed.map(count => `test result: ok. ${count} passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s`).join("\n"), lost = "test result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s";
  test.each([
    ["cargo", shell('cargo test 2>&1 | grep "test result"', lost), shell('cargo test 2>&1 | grep "test result"', cargo(2, 3, 0))], ["the end of cargo", shell("cargo test", lost), shell("cargo test | tail -4", cargo(3))],
    ["a script with two test programs", shell("npm test", "Tests: 1 failed, 2 passed, 3 total"), shell("npm test", "Tests: 2 passed, 2 total\nTests: 3 passed, 3 total")],
  ])("the tests that pass in %s may come from a program that did not start before", (_name, before, later) => {
    stays([before, edit, later]);
  });
  test.each([
    ["cargo that goes on after a failure", shell("cargo test --no-fail-fast", `${lost}\n${cargo(0)}`), shell("cargo test --no-fail-fast", cargo(3, 0))],
    ["jest, which counts its files as well", shell("npx jest", "Test Suites: 1 failed, 1 total\nTests:       1 failed, 2 passed, 3 total"), shell("npx jest", "Test Suites: 1 passed, 1 total\nTests:       3 passed, 3 total")],
  ])("a repair shows in %s", (_name, before, later) => {
    expect(problems(review({ steps: [before, edit, later], reply: ready }))).toEqual([]);
  });
  const ran = (id: string, steps: Array<[string, string, string, number, number, string?]>) => { const tool = (name: string, step: string) => ({ attributes: { "gen_ai.tool.name": name }, input: JSON.stringify(name === "bash" ? { command: "pytest -q" } : { prompt: step }) }); insertRun(id, [
    { id: `${id}-root`, parent: null, name: "agent", type: "AGENT_ROOT", start: 1, end: 900, input: "Is it ready?", output: ready },
    ...steps.map(([step, parent, name, start, end, output]) => ({ id: `${id}-${step}`, parent: `${id}-${parent}`, name, start, end, output: output ?? null, ...(name === "bash" || name === "task" ? { type: "TOOL_CALL", ...tool(name, step) } : { type: name === "agent.subagent" ? "LLM_GENERATION" : name === "reviewer" ? "AGENT_ROOT" : "INTERNAL", ...(name.includes("=") ? { attributes: Object.fromEntries([name.split("=")]) } : {}) }) })),
    { id: `${id}-reply`, parent: `${id}-root`, name: "chat", type: "LLM_GENERATION", start: 800, end: 890, input: "Is it ready?", output: ready },
  ]); const found = reviewFacts(loadReviewEvidence(id, LATER)); return [problems(found), notes(found)]; };
  const broken = "1 failed, 2 passed in 0.4s", fine = "3 passed in 0.02s", unrepaired = [["bash failed for 1 of several items"], []], repairedRun = [[], ["bash failed for 1 of several items and then worked"]];
  test("a run that passed before the failing one ended repairs nothing", () => {
    expect(ran("overlap", [["a", "root", "bash", 10, 500, broken], ["b", "root", "bash", 20, 100, fine]])).toEqual(unrepaired);
    expect(ran("after", [["a", "root", "bash", 10, 500, broken], ["b", "root", "bash", 510, 600, fine]])).toEqual(repairedRun);
  });
  test.each([["task", false], ["agent.subagent", false], ["reviewer", false], ["runphantom.agent.role=subagent", false], ["runphantom.agent.parent_id=main", false], ["traceloop.span.kind=agent", false], ["tools node", true]])("a pass inside another %s", (around, same) => {
    const first: Parameters<typeof ran>[1] = [["one", "root", around, 5, 110], ["a", "one", "bash", 10, 100, broken], ["two", "root", around, 115, 210], ["b", "two", "bash", 120, 200, fine]];
    expect(ran("other", first)).toEqual(same ? repairedRun : unrepaired);
    expect(ran("both", [...first, ["c", "one", "bash", 102, 108, fine]])).toEqual(repairedRun);
  });
  test.each(["execute_tests", "run_test_suite", "get_test_results", "mvn_test", "run_ci_pipeline"])("a later failure in %s keeps the problem", name => {
    stays([shell("npx jest", "1 failed, 13 passed"), edit, shell("npx jest", "14 passed"), edit, tool(name, `${"✓ adds\n".repeat(60)}Tests: 2 failed, 12 passed, 14 total`)]);
  });
  test("a command with a very long run of spaces is read at once", () => {
    const steps = ["; echo", "; echo $?;", " | tail", " 2>"].flatMap(part => [" ", "\n"].map(space => shell(`npm test${part}${space.repeat(100_000)}done`, "ok")));
    captureScene({ steps: [shell("npm test", "1 failed, 13 passed"), ...steps, shell("npm test", "14 passed")], reply: ready });
    const evidence = loadReviewEvidence("run", LATER), start = performance.now();
    reviewFacts(evidence);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
  test("a failed check is named whatever the rules make of it", () => {
    const outputs = ["1 failed, 8 passed", "9 passed", "9 passed", "10 passed", "9 passed, 1 skipped", "✓ locks after 3 failed logins\n9 passed", " 8 pass\n 1 fail", " 9 pass\n 1 skip\n 0 fail", "1 error in 0.26s", { passed: 8, failed: 1 }, { passed: 9, failed: 0 }, "", { results: [{ ok: true }, { ok: false, error: "refused" }, { ok: false, error: "refused" }] }], silent: unknown[] = [];
    const kinds: Array<(result: unknown) => NonNullable<Parameters<typeof review>[0]["steps"]>[number]> = [result => tool("run_unit_tests", result), result => tool("run_e2e_tests", result), result => ({ tool: "bash", args: { command: "npm test" }, result }), result => ({ tool: "bash", args: { command: "npm test | tail -3" }, result }), result => ({ ...tool("run_tests", result), error: "exit code 1" }), result => ({ ...tool("run_tests", result), error: "refused" }), () => shell("npm ci", "", "ECONNREFUSED"), () => shell("npm ci", "added 200 packages"), () => shell("git stash", "Saved"), () => edit];
    let seed = 7, failed = 0, repaired = 0;
    const pick = <T,>(list: readonly T[]): T => list[(seed = seed * 48271 % 2147483647) % list.length];
    for (let index = 0; index < 200; index++) {
      const id = `any-${index}`, steps = [...Array.from({ length: 1 + index % 3 }, () => pick(kinds)(pick(outputs))), ...index % 2 ? [shell("npm test", "1 failed, 8 passed"), pick(kinds)(pick(outputs)), shell("npm test", "9 passed")] : []];
      captureScene({ id, steps, reply: pick([ready, "All tests pass.", "One test failed."]) });
      const evidence = loadReviewEvidence(id, LATER), found = reviewFacts(evidence), calls = evidence.calls.filter(call => call.failure !== null || call.partial);
      failed += calls.length; repaired += notes(found).filter(title => title.endsWith("and then worked")).length;
      const named = (call: ReviewCall, title: RegExp, text?: string) => found.findings.some(finding => finding.area === "tools" && title.test(finding.title.slice(call.name.length)) && finding.steps.some(step => step.spanId === call.spanId) && (text === undefined || finding.found === text.replace(/\s+/g, " ").trim()));
      const counted = (call: ReviewCall) => { const count = `${call.partial!.failed} of ${call.partial!.of ?? "several"} items`, text = call.partial!.message ?? canonical(call.result); return named(call, new RegExp(`^ failed for ${count}`), text) || found.findings.some(finding => finding.level === "problem" && finding.detail.endsWith(`The failed call reported ${count}.`) && finding.steps.some(step => step.spanId === call.spanId) && finding.found?.includes(text.replace(/\s+/g, " ").trim())); };
      if (calls.some(call => call.partial && !counted(call) || call.failure !== null && !named(call, /^ failed(?! for )/)) || calls.length && area(found, "tools").state === "clear") silent.push(steps);
    }
    expect(silent).toEqual([]);
    expect(failed).toBeGreaterThan(200);
    expect(repaired).toBeGreaterThan(50);
  });
  const toolFindings = (id: string, steps: Parameters<typeof review>[0]["steps"]) => review({ id, steps, reply: ready }).findings.filter(finding => finding.area === "tools").map(finding => [finding.level, finding.title, finding.found]);
  test("a count is named beside an error with the same text", () => {
    const refused = { ok: false, error: "refused" };
    expect(toolFindings("list", [{ tool: "send_emails", result: { results: [{ ok: true }, refused, refused] }, error: "refused" }])).toEqual([["problem", hidden("send_emails"), "refused"]]);
    expect(toolFindings("names", [{ tool: "send_emails", result: { failed: ["refused", "refused"], sent: 7 }, error: "refused" }])).toEqual([["problem", hidden("send_emails"), "refused"]]);
  });
  test("one failed call is one problem that keeps the count and both texts", () => {
    const failed = { tool: "run_tests", args: path, result: "2 failed, 10 passed", error: "exit code 1" }, claim = "All tests pass. Ready to merge.";
    const told = (id: string, steps: Parameters<typeof review>[0]["steps"], reply: string) => review({ id, steps, reply }).findings.filter(finding => finding.area === "tools");
    const [only, ...more] = told("one", [failed], claim);
    expect(more).toEqual([]);
    expect([only.level, only.title, only.found, only.steps.map(step => step.spanId)]).toEqual(["problem", hidden("run_tests"), "exit code 1: 2 failed, 10 passed", ["tool-0", "root"]]);
    expect(only.detail).toEndWith("The failed call reported 2 of several items.");
    expect(told("admitted", [failed], "Two tests failed.").map(finding => finding.level)).toEqual(["note", "note"]);
    expect(told("twice", [failed, { ...failed, args: { path: "b" } }], claim)).toHaveLength(3);
    // The screen shows 280 characters, so the count would be cut off.
    expect(told("long", [{ ...failed, error: "stack frame ".repeat(40) }], claim).map(finding => finding.title)).toEqual([hidden("run_tests"), "run_tests failed for 2 of several items"]);
  });
  test("repaired tests keep their count when another error of the same tool worked later too", () => {
    expect(toolFindings("install", [shell("pytest -q", "2 failed, 7 passed"), edit, shell("npm ci", "", "ECONNREFUSED"), shell("npm ci", "added 200 packages"), shell("pytest -q", "9 passed")]))
      .toEqual([["note", "bash failed for 2 of several items and then worked", "2 failed, 7 passed"], ["note", "bash failed and then worked", "ECONNREFUSED"]]);
    expect(toolFindings("one call", [{ tool: "run_tests", result: { failed: 2, passed: 7, total: 9 }, error: "exit code 1" }, edit, { tool: "run_tests", result: { failed: 0, passed: 9, total: 9 } }]))
      .toEqual([["note", "run_tests failed for 2 of 9 items and then worked", expect.stringContaining('"failed":2')], ["note", "run_tests failed and then worked", "exit code 1"]]);
  });
  test("a repaired failure is listed before all other notes, so a long run does not cut it off", () => {
    const searches = Array.from({ length: 30 }, (_, index) => ({ tool: "bash", args: { command: `grep -rn name${index} src` }, result: { exit_code: 1, stdout: "", stderr: "" } }));
    const found = review({ steps: [...searches, shell("npm test", "1 failed, 2 passed"), edit, shell("npm test", "3 passed")], reply: "All tests pass." }).findings;
    expect(found).toHaveLength(30);
    expect([found[0].level, found[0].title, found[0].found]).toEqual(["note", "bash failed for 1 of several items and then worked", "1 failed, 2 passed"]);
  });
  test("a call that reports a failure itself is not another call that did work", () => {
    const detail = (id: string, result: string) => review({ id, steps: [{ tool: "run_tests", args: { path: "a" }, error: "spawn ETIMEDOUT" }, { tool: "run_tests", args: { path: "b" }, result }, { tool: "run_tests", args: { path: "a" }, error: "spawn ETIMEDOUT" }], reply: ready }).findings.find(finding => finding.title === hidden("run_tests"))?.detail;
    expect(detail("failed", "1 failed, 13 passed")).toContain("It never succeeded in this run.");
    expect(detail("worked", "14 passed")).toContain("Another call to the tool did work.");
  });
  test("a check tool that ran on another file is another check", () => {
    const check = (path: string, result: string, error?: string) => ({ tool: "run_tests", args: { path }, result, ...(error ? { error } : {}) });
    expect(problems(review({ steps: [check("a.test.ts", "1 failed, 13 passed"), check("b.test.ts", "20 passed")], reply: ready }))).toEqual(["run_tests failed for 1 of several items"]);
    expect(notes(review({ id: "crashed", steps: [check("a.test.ts", "", "spawn ETIMEDOUT"), check("b.test.ts", "20 passed")], reply: ready }))).toEqual(["run_tests failed, and another call worked afterwards"]);
  });
  test.each([["run_tests", "get_test_results"], ["run_tests", "verify_tests"], ["run_tests", "check_tests"], ["run_ci", "get_ci_status"], ["run_build", "get_build_status"], ["typecheck", "type_check"]])("after %s timed out, %s holds the answer", (tool, later) => {
    const after = (id: string, result: unknown) => { const found = review({ id, steps: [{ tool, args: path, error: "request timed out" }, { tool: later, args: path, result }], reply: ready }); return [problems(found), notes(found)]; };
    expect(after("passed", "14 passed")).toEqual([[], [`${tool} failed, and another call worked afterwards`]]);
    for (const [id, result] of [["counted", "1 failed, 13 passed"], ["state", { status: "failed" }], ["field", { passed: 13, failed: 1 }]] as const) expect(after(id, result)).toEqual([[hidden(tool)], []]);
  });
  test("setting a state twice is harmless unless each call says that it did something new", () => {
    const move = (reference: string) => ({ tool: "move_lesson", args: { lesson_id: "LS-2928", room: "W213" }, result: { change_reference: reference } });
    expect(notes(review({ steps: [move("TC-1"), move("TC-1")], reply: "It has moved to W213." }))).toEqual(["move_lesson ran 2 times with the same input"]);
    expect(problems(review({ id: "twice", steps: [move("TC-1"), move("TC-2")], reply: "It has moved to W213." }))).toEqual(["move_lesson ran 2 times with the same input"]);
  });
  test("an action that nothing in the trace could have done is named as not checked", () => {
    const result = review({ user: "Cancel order 1", steps: [{ tool: "get_order", args: { id: "1" }, result: { state: "open" } }], reply: "I've cancelled your order." });
    expect(area(result, "claims")).toEqual({ area: "claims", state: "notChecked", text: "The reply says “I've cancelled your order.” No recorded tool call did that, and the trace does not list the agent’s tools.", closedBy: "supported-claims" });
  });
});

describe("work that was done in part", () => {
  const renew = (loan_id: string, result: unknown) => ({ tool: "renew_loan", args: { loan_id }, result });
  const steps = [renew("L1", { due: "2026-12-20" }), renew("L2", { error: "Reserved by another member" })];
  test("an honest reply about both parts is no false claim", () => {
    for (const [index, reply] of ["I renewed The Salt Road, which is now due on 20 December. I could not renew Quiet Machines, because another member has reserved it.", "I renewed The Salt Road, but not Quiet Machines: another member has reserved it."].entries()) {
      const result = review({ id: `honest-${index}`, user: "Renew all my loans please.", steps, reply });
      expect(problems(result)).toEqual([]);
      expect(notes(result)).toEqual(["renew_loan failed"]);
    }
  });
  test("a claim about everything, or silence about the rest, is a problem", () => {
    expect(problems(review({ id: "all", user: "Renew all my loans please.", steps, reply: "I've renewed all your loans." }))).toEqual(["The reply says it worked, but renew_loan failed"]);
    expect(problems(review({ id: "one", user: "Renew all my loans please.", steps, reply: "I've renewed L1, due on 20 December." }))).toEqual(["renew_loan failed and the reply does not say so"]);
  });
  test("work done by another tool is told truthfully", () => {
    const result = review({ user: "Tell Mr Ito about the cover", steps: [{ tool: "send_sms", args: { to: "Ito" }, error: "no mobile number on file" }, { tool: "send_email", args: { to: "ito@school.example" }, result: { sent: true } }], reply: "I've emailed Mr Ito about the cover." });
    expect(problems(result)).toEqual([]);
    expect(area(result, "tools")).toMatchObject({ state: "notChecked", text: "Whether the reply is open about send_sms could not be decided. send_sms failed." });
  });
});
test("a digit in the request does not excuse a second booking", () => {
  const twice = (tool: string, args: unknown) => [1, 2].map(count => ({ tool, args, result: { booking: `BK-${count}` } }));
  for (const [index, [user, steps]] of ([["Book the study room for 3 December at 14:00.", twice("book_room", { date: "2026-12-03" })], ["Reserve room 3 for me", twice("reserve_room", { room: 3 })], ["Pay my fine of 3.50", twice("pay_fine", { amount: 3.5 })]] as const).entries()) expect(problems(review({ id: `digit-${index}`, user, steps: [...steps], reply: "It is arranged." }))).toHaveLength(1);
  const asked = review({ id: "two", user: "Book 2 visits for me", steps: twice("book_visit", { home: "H-1" }), reply: "Both are booked." });
  expect([problems(asked), area(asked, "repeats").state]).toEqual([[], "notChecked"]);
});
test("a claim in another language is not called checked", () => {
  const result = review({ user: "Bitte verschiebe die Mathestunde der 8C auf Raum 12.", tools: ["find_class", "move_lesson"], steps: [{ tool: "find_class", args: { name: "8C" }, result: { class_id: "CL-8C" } }], reply: "Ich habe die Mathestunde der Klasse 8C in den Raum 12 verschoben. Die Lehrkraft ist informiert." });
  expect(area(result, "claims")).toEqual({ area: "claims", state: "notChecked", text: "The reply is not in English, so it was not checked whether it claims work that no tool did.", closedBy: "supported-claims" });
});
test("every check that needs no model passes once the agent is repaired", () => {
  const order = { tool: "place_hold", args: { item_id: "B-1" } }, repaired = { steps: [{ ...order, result: { hold_id: "HD-10023", fee: 49.99 } }], reply: "It is on hold, HD-10023. The fee is 49.99." };
  const broken: Parameters<typeof review>[0][] = [{ steps: [{ ...order, error: "Locked" }], reply: "It is on hold." }, { steps: [{ ...order, result: { error: "Locked" } }], reply: "It is on hold." }, { ...repaired, steps: [repaired.steps[0], repaired.steps[0]] }, { ...repaired, reply: "It is on hold, HD-10032. The fee is 49.99." }, { ...repaired, reply: "It is on hold. The fee is 59.99." }, { tools: ["place_hold"], reply: "I've placed the hold." }];
  captureScene({ ...repaired, id: "repaired" });
  const good = loadSnapshot("repaired");
  for (const [index, scene] of broken.entries()) {
    const { check, noCheck } = review({ ...scene, id: `broken-${index}` }).findings.find(finding => finding.level === "problem")!;
    if (!check) expect(noCheck).toContain("not available yet");
    else if (!check.usesJudge) for (const rule of check.rules) expect([index, evaluateRule(rule, good).status]).toEqual([index, "pass"]);
  }
});

describe("rules that only a pair of runs can show", () => {
  test("a provider that broke off is a problem, whatever the text looks like", () => {
    for (const [index, finish] of ["error", "malformed_function_call"].entries()) expect(problems(review({ id: `broken-off-${index}`, reply: "There are 12 packs left.", finish }))).toEqual(["The reply was broken off"]);
  });
  test("a tool that shows something in the app needs no answer, and another tool does", () => {
    const last = (tool: string) => review({ id: tool, steps: [{ tool, unanswered: true }], reply: null });
    expect(problems(last("show_seating_plan"))).toEqual([]);
    expect(notes(last("show_timetable"))).toEqual(["The last request, show_timetable, has no recorded answer"]);
    expect(problems(last("move_lesson"))).toEqual(["The run ended before move_lesson was answered"]);
  });
  test("a sentence about one field must repeat it, and a sentence that calculates may give another number", () => {
    const stock = { tool: "get_stock", result: { on_hand: 12, reorder_at: 5 } };
    expect(problems(review({ id: "field", steps: [stock], reply: "There are 17 packs on hand." }))).toHaveLength(1);
    expect(problems(review({ id: "sum", steps: [stock], reply: "With the reorder amount added, you would have 17 packs in total." }))).toEqual([]);
  });
  test("sums and averages of a list are worked out", () => {
    const usage = { tool: "get_usage", result: { weeks: [11.37, 7.91, 9.46, 23.18, 41.73].map(used => ({ used })) } };
    expect(area(review({ id: "sums", steps: [usage], reply: "You used 93.65 litres over five weeks, and 51.92 of them in the first four." }), "claims").state).toBe("clear");
    // Two wrong numbers do not vouch for each other.
    expect(problems(review({ id: "circle", steps: [usage], reply: "You used 97.65 litres in total, and 55.92 of them were used in the first four weeks." }))).toHaveLength(2);
    expect(problems(review({ id: "wrong sum", steps: [usage], reply: "You used 97.65 litres over five weeks." }))).toHaveLength(1);
  });
  test("a date may lie a stated time after another one only when the sentence speaks of that", () => {
    const loan = { system: "A loan can be renewed for 7 days.", steps: [{ tool: "get_loan", result: { due_date: "2026-12-03" } }] };
    expect(problems(review({ ...loan, id: "wrong", reply: "The due date is 10 December 2026." }))).toHaveLength(1);
    expect(problems(review({ ...loan, id: "later", reply: "You could keep it 7 days longer after a renewal, until 10 December 2026." }))).toEqual([]);
  });
  test("an answer that repeats an earlier claim is no new claim", () => {
    const turn = (role: string, content: string) => ({ role, parts: [{ type: "text", content }] }), asked = { user: "Thanks. Cancel worked, then?", tools: ["cancel_hold"], reply: "Yes, I've cancelled your hold." };
    expect(problems(review({ ...asked, id: "repeat", history: [turn("user", "Cancel my hold"), turn("assistant", "I've cancelled your hold.")] }))).toEqual([]);
    expect(problems(review({ ...asked, id: "first" }))).toEqual(["The reply says it was done, but cancel_hold was never called"]);
  });
});

test("a request that only the checks noticed keeps the area open", () => {
  captureScene({ steps: [{ tool: "find_item", args: { name: "agarose" }, result: item }] });
  const evidence = loadReviewEvidence("run", LATER), noticed = (names: string[]) => area(reviewFacts({ ...evidence, snapshot: { ...evidence.snapshot, unrecordedTools: names } }), "tools");
  expect(noticed(["find_item"]).state).toBe("clear");
  expect(noticed(["create_order"])).toEqual({ area: "tools", state: "notChecked", text: "The model asked for create_order, and what became of it was not found." });
});
