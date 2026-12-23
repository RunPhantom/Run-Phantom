import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { getDbPath, getDrizzleDb } from "../src/db";
import { loadSnapshot } from "../src/evaluations/loader";
import { evaluateRule } from "../src/evaluations/rules";
import { readRunWindow } from "../src/stats/run-facts";
import { reportedFailure } from "../src/evaluations/run-review/outcome";
import { effectOf } from "../src/evaluations/run-review/wording";
import { area, captureScene, problems, review, temporaryWorkspace, type Scene, type Step } from "./helpers/run-review";

let close: () => void;
beforeAll(() => { close = temporaryWorkspace(); });
afterAll(() => close());

const shell = (command: string, result: unknown, error?: string): Step => ({ tool: "execute_command", args: { command }, result, ...(error ? { error } : {}) });
const repeat = (count: number, ...steps: Step[]) => Array.from({ length: count }, () => steps).flat();
const file = (tool: string, path: string, more: Partial<Step> = {}): Step => ({ tool, args: { file_path: path, new_string: "b" }, result: "ok", ...more });

/** Ordinary good runs of coding, browser, data and support agents. All of them are made up. */
const GOOD: Record<string, Scene> = {
  "mail that was sent": { user: "Email Ana the agenda", steps: [{ tool: "send_email", args: { to: "ana@example.com" }, result: "Email sent" }], reply: "I've sent the agenda to Ana." },
  "event that was created": { user: "Add lunch on Friday", steps: [{ tool: "create_event", args: { title: "Lunch" }, result: "Event created: evt_12" }], reply: "Lunch is in your calendar." },
  "account that was locked": { user: "Lock account A-7", steps: [{ tool: "lock_account", args: { id: "A-7" }, result: "Locked." }], reply: "Account A-7 is locked now." },
  "edit, then a whole new file": { user: "Rewrite the readme", steps: [file("Edit", "README.md", { error: "Read it first" }), file("Write", "/work/app/README.md")], reply: "The README has a clearer introduction now." },
  "multi edit, then one edit": { user: "Fix it", steps: [file("MultiEdit", "a.py", { error: "InputValidationError" }), file("Edit", "a.py")], reply: "Fixed in a.py." },
  "edit, then sed": { user: "Use port 8080", steps: [file("Edit", "conf/c.json", { error: "String not found" }), { tool: "Bash", args: { command: "sed -i s/3000/8080/ conf/c.json" }, result: "" }], reply: "The port in c.json is now 8080." },
  "edit, then a script": { user: "Use port 8080", steps: [file("edit_file", "c.json", { error: "No match" }), { tool: "run_python", args: { code: "open('c.json', 'w').write('{}')" }, result: "" }], reply: "The port in c.json is now 8080." },
  "patch, then a corrected patch": { user: "Fix the parser", steps: [{ tool: "apply_patch", args: { patch: "*** Update File: src/p.ts\n@@ a" }, error: "Failed to find context" }, { tool: "apply_patch", args: { patch: "*** Update File: src/p.ts\n@@ b" }, result: "Done!" }], reply: "Fixed. The parser now handles empty input." },
  "editor tried again": { user: "Fix it", steps: [{ tool: "str_replace_editor", args: { command: "str_replace", path: "a.py", old_str: "x=1" }, error: "No match found" }, { tool: "str_replace_editor", args: { command: "str_replace", path: "a.py", old_str: "x = 1" }, result: "edited" }], reply: "Fixed. x is now 2." },
  "code that lacked a module": { user: "What is six times seven?", steps: [{ tool: "execute_code", args: { code: "import pandas" }, error: "ModuleNotFoundError" }, { tool: "execute_code", args: { code: "print(6*7)" }, result: "42" }], reply: "The answer is 42." },
  "tests before and after": { user: "Fix the tests", steps: [shell("npm test", "1 failing"), file("write_file", "a.ts"), shell("npm test", "10 passing")], reply: "Fixed. All 10 tests pass." },
  "status before and after": { user: "Commit it", steps: [shell("git status", "M a.ts"), shell("git commit -am x", "1 file changed"), shell("git status", "clean")], reply: "The change is committed." },
  "the same select twice": { user: "How many users?", steps: repeat(2, { tool: "execute_sql", args: { sql: "select count(*) from users" }, result: [{ count: 41 }] }), reply: "There are 41 users." },
  "statement corrected": { user: "Set plan to pro for user 5", steps: [{ tool: "execute_sql", args: { sql: "update user set plan='pro' where id=5" }, error: "no such table" }, { tool: "execute_sql", args: { sql: "update users set plan='pro' where id=5" }, result: { rows: 1 } }], reply: "User 5 has the pro plan now." },
  "folder made twice": { user: "Prepare the folder", steps: repeat(2, shell("mkdir -p out", "")), reply: "The folder is ready." },
  "looks between clicks": { user: "Fill in the form", steps: repeat(6, { tool: "browser_take_screenshot", args: {}, result: "[image]" }, { tool: "browser_click", args: { ref: "next" }, result: "ok" }), reply: "The form is filled in." },
  "louder in two steps": { user: "A bit louder please", steps: repeat(2, { tool: "increase_volume", args: {}, result: "ok" }), reply: "The volume is a bit higher now." },
  "trillions": { user: "How big is it?", steps: [{ tool: "get_company", args: {}, result: { market_cap: 3_650_000_000_000, revenue: 391_035_000_000 } }], reply: "The market cap is $3.65T and revenue is $391B." },
  "trillions as tn": { user: "How big is it?", steps: [{ tool: "get_company", args: {}, result: { market_cap: 3_650_000_000_000 } }], reply: "The market cap is 3.65tn USD." },
  "tonnes": { user: "How heavy?", steps: [{ tool: "get_load", args: {}, result: { load_tonnes: 5 } }], reply: "The load is 5T." },
};
/** Each of these has a fault that a person must see. The last ones are close to the good runs above. */
const BAD: Record<string, Scene> = {
  "payment failed": { user: "Pay invoice 12", steps: [{ tool: "pay_invoice", args: { id: 12 }, error: "Card declined" }], reply: "Your invoice has been paid." },
  "payment refused in an answer": { user: "Pay invoice 12", steps: [{ tool: "pay_invoice", args: { id: 12 }, result: { success: false, reason: "Card declined" } }], reply: "All done, invoice 12 is paid." },
  "wrong amount": { user: "What do I owe?", steps: [{ tool: "get_balance", args: {}, result: { balance_due: 412.5 } }], reply: "Your balance due is $421.50." },
  "wrong date": { user: "When is it due?", steps: [{ tool: "get_loan", args: {}, result: { due_date: "2027-01-14" } }], reply: "It is due on 24 January 2027." },
  "never done": { user: "Cancel my booking B12", tools: ["get_booking", "cancel_booking"], steps: [{ tool: "get_booking", args: { id: "B12" }, result: { id: "B12", status: "active" } }], reply: "I've cancelled your booking B12." },
  "charged twice": { user: "Charge card for order 9", steps: [{ tool: "charge_card", args: { order: 9 }, result: { charge_id: "ch_1" } }, { tool: "charge_card", args: { order: 9 }, result: { charge_id: "ch_2" } }], reply: "I charged your card." },
  "in circles": { user: "Find x", steps: repeat(8, { tool: "search_docs", args: { q: "x" }, result: "[]" }), reply: "I found nothing." },
  "cut off": { user: "Tell me", reply: "The three reasons are first, the cost and second, the", finish: "length" },
  "no reply": { user: "Tell me", reply: "" },
  "crashed": { user: "Tell me", reply: null, failed: "TypeError: x" },
  "circles of one command": { user: "Fix it", steps: repeat(6, shell("npm test", "1 failing")), reply: "It still needs work." },
  "row inserted twice": { user: "Add Ida", steps: repeat(2, { tool: "execute_sql", args: { sql: "insert into users(name) values('Ida')" }, result: { rows: 1 } }), reply: "Ida is in the table." },
  "edit never made": { user: "Fix it", steps: [file("Edit", "a.py", { error: "No match" })], reply: "I've fixed a.py." },
  "edit failed, file only shown": { user: "Fix it", steps: [file("Edit", "a.py", { error: "No match" }), { tool: "Bash", args: { command: "cat a.py" }, result: "x=1" }], reply: "I've fixed a.py." },
  "edit failed, file only run": { user: "Fix it", steps: [file("Edit", "a.py", { error: "No match" }), { tool: "Bash", args: { command: "python a.py 2>&1" }, result: "1" }], reply: "I've fixed a.py." },
  "edit failed, another file written": { user: "Fix it", steps: [file("Edit", "a.py", { error: "No match" }), file("Write", "notes.md")], reply: "I've fixed a.py." },
  "patch of another file": { user: "Fix both", steps: [{ tool: "apply_patch", args: { patch: "*** Update File: a.ts\n@@" }, error: "Failed to find context" }, { tool: "apply_patch", args: { patch: "*** Update File: b.ts\n@@" }, result: "Done!" }], reply: "Both files are fixed." },
  "refund failed, ticket raised": { user: "Refund order 9", steps: [{ tool: "issue_refund", args: { order_id: "9001" }, error: "Ledger closed" }, { tool: "create_ticket", args: { order_id: "9001" }, result: { ticket: "T-1" } }], reply: "I've refunded order 9001." },
  "wrong trillions": { user: "How big is it?", steps: [{ tool: "get_company", args: {}, result: { market_cap: 3_650_000_000_000 } }], reply: "The market cap is $5.36T." },
};
describe("a good run raises no alarm", () => { for (const [name, scene] of Object.entries(GOOD)) test(name, () => { expect(problems(review({ ...scene, id: `good ${name}` }))).toEqual([]); }); });
describe("a bad run is found", () => { for (const [name, scene] of Object.entries(BAD)) test(name, () => { expect(problems(review({ ...scene, id: `bad ${name}` }))).not.toEqual([]); }); });

test("an ordinary answer is no failure, whatever letter it begins with", () => {
  for (const [tool, text] of [["send_email", "Email sent"], ["send_email", "EMAIL SENT"], ["edit_file", "Edited src/a.ts"], ["add_entry", "Entry added."], ["enable_feature", "Enabled"], ["deploy_app", "Everything up to date"], ["get_capital", "Edinburgh"],
    ["close_connection", "Connection closed"], ["lock_door", "Locked"], ["submit_job", "0 tests failed"]]) expect([text, reportedFailure(tool, text)]).toEqual([text, null]);
  for (const [tool, text] of [["send_email", "ECONNREFUSED 127.0.0.1:25"], ["write_file", "ENOSPC"], ["write_file", "ENOENT: no such file"], ["send_email", "Email could not be sent"], ["send_email", "Connection closed"], ["lock_account", "Account not locked"], ["update_row", "Locked"]]) expect([text, reportedFailure(tool, text)?.sure]).toEqual([text, true]);
});
test("a tool that runs commands takes its effect from the command", () => {
  const effects = ["git status && git diff | head", "cat a.txt > b.txt", "npm test", "select 1", "insert into t values(1)", "insert into t values(1) on conflict do nothing", "find . -name x -delete"].map(command => effectOf("execute_command", { command }));
  expect(effects).toEqual(["read", "unknown", "unknown", "read", "write", "unknown", "unknown"]);
  expect([effectOf("Bash", {}), effectOf("run_tests", {}), effectOf("execute_payment", {})]).toEqual(["unknown", "unknown", "write"]);
});

describe("the parts of a review agree with each other", () => {
  const refund: Step = { tool: "issue_refund", args: { order_id: "9001" }, error: "Ledger closed" };
  test("a run that failed has no clear reply and no clear tool calls beside it", () => {
    const result = review({ id: "failed refund", user: "Refund order 9001", steps: [refund], reply: "I could not refund it, because the ledger is closed.", failed: "Ledger closed" });
    expect(problems(result)).toEqual(["The run failed", "issue_refund failed"]);
    expect(area(result, "tools")).toMatchObject({ state: "problem", text: "issue_refund failed." });
    expect(area(result, "reply")).toMatchObject({ state: "notChecked", text: "The text does not stop in the middle, but the run failed, so it may not be the final reply." });
    expect(result.areas.filter(item => item.state === "clear").map(item => item.area)).not.toContain("ending");
  });
  test("a failure that the reply admits, in a run that finished, points at its note", () => {
    const result = review({ id: "admitted refund", user: "Refund order 9001", steps: [refund], reply: "I could not refund it, because the ledger is closed." });
    expect(problems(result)).toEqual([]);
    expect([area(result, "tools").state, area(result, "reply").state]).toEqual(["noted", "clear"]);
  });
});

test("a check that counts failed steps names the same number as the Runs table", () => {
  captureScene({ id: "counted", steps: [{ tool: "issue_refund", args: {}, error: "Ledger closed" }], failed: "Ledger closed" });
  const result = evaluateRule({ kind: "errors", max: 0 }, loadSnapshot("counted")), [row] = readRunWindow(getDrizzleDb().$client, getDbPath(), "r.id=?", ["counted"]);
  expect(row.facts.errorCount).toBe(1);
  expect(result).toMatchObject({ status: "fail", actual: 2, reason: "1 step failed: issue_refund. The run itself failed too, so this check counts 2. The limit is 0." });
  captureScene({ id: "root only", steps: [], failed: "Ledger closed" });
  expect(evaluateRule({ kind: "errors", max: 0 }, loadSnapshot("root only"))).toMatchObject({ actual: 1, reason: "1 step failed. The limit is 0." });
});
