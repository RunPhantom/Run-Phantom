import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearAll, closeDb, getDrizzleDb } from "../src/db";
import { createEvaluationService } from "../src/evaluations/service";
import { PRICE_TABLE_REVISION } from "../src/pricing/list-prices";
import { RUNPHANTOM_SECRET_STORE_PATH_ENV } from "../src/secret-store";
import { buildFrozenResults, FROZEN_RESULTS, readFrozenResults, withoutAdditions } from "./fixtures/evaluation-frozen-results";

const names = ["RUNPHANTOM_DB_PATH", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "RUNPHANTOM_OPENAI_API_KEY", "RUNPHANTOM_ANTHROPIC_API_KEY", RUNPHANTOM_SECRET_STORE_PATH_ENV];
const saved = new Map(names.map(name => [name, process.env[name]]));
const frozen = JSON.parse(readFileSync(FROZEN_RESULTS, "utf8"));
let directory: string;
beforeAll(() => {
  directory = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-frozen-results-"));
  closeDb();
  for (const name of names) delete process.env[name];
  process.env.RUNPHANTOM_DB_PATH = path.join(directory, "owner.db");
  process.env[RUNPHANTOM_SECRET_STORE_PATH_ENV] = path.join(directory, "secrets.json");
  process.env.OPENAI_API_KEY = process.env.ANTHROPIC_API_KEY = "synthetic-frozen-results-key";
  getDrizzleDb();
});
beforeEach(() => clearAll());
afterAll(() => {
  closeDb();
  for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  rmSync(directory, { recursive: true, force: true });
});

/** Clearer sentences for the same verdicts. A wording that is not listed here, or any other change, still fails. */
const REWORDED: ReadonlyArray<[now: string, before: string]> = [
  ["The response contains the expected text.", "Applied contains to the selected captured response"],
  ["The response does not contain the expected text.", "Applied contains to the selected captured response"],
  ["The response does not contain the unwanted text.", "Applied notContains to the selected captured response"],
  ["The response contains text it must not.", "Applied notContains to the selected captured response"],
  ["The response is valid JSON.", "Selected response is valid JSON"],
  ["The response is not valid JSON.", "Selected response is not valid JSON"],
  ["Response JSON, refund.amount is the expected value.", "Compared the selected JSON value using structural equality"],
  ["Response JSON, refund.amount is not the expected value.", "Compared the selected JSON value using structural equality"],
  ["The tools were called in the expected order.", "Compared the recorded normalized tool calls with the declared requirement"],
  ["find_order was never called.", "Compared the recorded normalized tool calls with the declared requirement"],
  ["issue_refund was called 1 time with the same orderId. The limit is 1.", "Observed 1 attempt(s) for the busiest key against a limit of 1"],
  ["issue_refund was called 2 times with the same orderId. The limit is 1.", "Observed 2 attempt(s) for the busiest key against a limit of 1"],
  ["A call to issue_refund has no readable text or number in orderId, so repeats cannot be counted.", "A matching call lacks a usable string grouping key"],
  ["Every call to issue_refund has the expected amount.", "Every captured call with the declared name has the expected argument value"],
  ["issue_refund call 1 input, amount is not the expected value.", "A captured tool call has a different argument value"],
  ["The input of a call to issue_refund was not captured in full.", "Tool argument or identity evidence is missing, withheld, incomplete, redacted, truncated or invalid"],
  ["The run cost 0.0012 USD. The limit is 0.01.", "Recorded costUsd 0.0012 is within the declared maximum 0.01"],
  ["The run took 50 ms. The limit is 60.", "Recorded durationMs 50 is within the declared maximum 60"],
  ["The run took 90 ms. The limit is 60.", "Recorded durationMs 90 exceeds the declared maximum 60"],
  ["No step failed.", "Compared recorded error spans with the declared maximum"],
  ["A step is missing or never ended. Such a run can fail a check but never pass one.", "Captured trace evidence is incomplete; finished-run checks cannot be certified."],
  ["It is not clear which step holds the reply of the agent. Choose the response step.", "No unambiguous terminal main-agent response is captured; select the response span."],
  ["The run recorded another input than this case has.", "Candidate input does not match the frozen case input"],
  ["It is not clear what the run was asked. Record the input and the reply on one step around your agent.", "Case or candidate input is unavailable"],
  ["The trace has no finished end, so later steps may be missing.", "Captured trace is incomplete; a finished-run outcome cannot be certified"],
  ["| Cost (USD) |", "| Reported cost (USD) |"],
  // A judge cost names the price table it was estimated with. The amounts in these results are the same in both.
  [PRICE_TABLE_REVISION, "runphantom-list-prices/2026-11-25"],
];
/** What an older build would have written: saved rows hold JSON text, and reports hold reasons inside longer text. */
function asBefore(value: unknown): Record<string, any> {
  const stripped = JSON.parse(JSON.stringify(withoutAdditions(value)), (key, item) => key === "data" && typeof item === "string" ? JSON.stringify(withoutAdditions(JSON.parse(item))) : item);
  return JSON.parse(REWORDED.reduce((text, [now, before]) => text.replaceAll(now, before), JSON.stringify(stripped)));
}
/**
 * What an earlier build made of the same runs. Three things were meant to change since: tool checks and a text that must not appear have a new version, and a run
 * without a recorded model call no longer reads as one that called no tools.
 */
function asEarlierBuild(value: unknown, seen: { versions: number; snapshots: number; unfinished: number }): unknown {
  if (Array.isArray(value)) return value.map(item => asEarlierBuild(item, seen));
  if (typeof value === "string") {
    // Rows store their record as JSON text. JUnit reports name the version inside a sentence.
    if (/^(?:\{"evaluationVersion"|\[")/.test(value)) return JSON.stringify(asEarlierBuild(JSON.parse(value), seen));
    return value.replace(/\b(?:trajectory:2|toolcount:3|toolargs:3|forbidden:1)\b/g, version => { seen.versions++; return version === "forbidden:1" ? "code:2" : version === "toolcount:3" ? "toolcount:1" : version.replace(/\d$/, digit => String(Number(digit) - 1)); });
  }
  if (!value || typeof value !== "object") return value;
  const { modelCallMissing, ...fields } = value as Record<string, unknown>;
  if (modelCallMissing) {
    seen.snapshots++;
    // No model call was recorded, so the run has a gap, and a judge may only be asked because nothing in it is hidden.
    expect(fields.nothingHidden).toBe(true); delete fields.nothingHidden;
    expect(fields).toMatchObject({ tools: [], toolsComplete: false, warnings: [expect.stringContaining("No model call was recorded")], metrics: { toolCalls: null } });
    Object.assign(fields, { toolsComplete: true, warnings: [], metrics: { ...fields.metrics as object, toolCalls: 0 } });
  }
  // An unfinished run without a model call used to report zero tool calls as well.
  const metrics = fields.metrics as { toolCalls?: number | null } | undefined;
  if (fields.complete === false && Array.isArray(fields.tools) && !fields.tools.length && metrics?.toolCalls === null) fields.metrics = { ...metrics, toolCalls: 0 };
  // The agent step without an end holds a reply that nobody may use. A snapshot of a whole run gets none of these fields.
  if (fields.complete === false && fields.runId === "unfinished") {
    seen.unfinished++;
    expect(fields).toMatchObject({ nothingHidden: true, output: { value: null, elsewhere: "unended" } });
    delete fields.nothingHidden;
    const { elsewhere: _elsewhere, ...output } = fields.output as Record<string, unknown>; fields.output = output;
  }
  const earlier: Record<string, unknown> = Object.fromEntries(Object.entries(fields).map(([key, item]) => [key, asEarlierBuild(item, seen)]));
  if ("digest" in earlier && earlier.snapshot) earlier.digest = createHash("sha256").update(JSON.stringify(earlier.snapshot)).digest("hex");
  return earlier;
}

describe("results saved before the third evaluation wave", () => {
  test("the same runs still give identical hashes, snapshots, verdicts, judge requests and reports, apart from new fields and listed wording", async () => {
    const built = asBefore(await buildFrozenResults()), { requested } = built.snapshots;
    // The one verdict that was meant to change: a tool the model asked for, without a recorded run, no longer reads as "no tool was called".
    expect(requested.snapshot).toEqual({ ...frozen.snapshots.requested.snapshot, toolsComplete: false, unrecordedTools: ["issue_refund"], nothingHidden: true,
      warnings: [expect.stringContaining("The model requested a tool that has no recorded execution (issue_refund)")], metrics: { ...frozen.snapshots.requested.snapshot.metrics, toolCalls: null } });
    built.snapshots.requested = frozen.snapshots.requested;
    const seen = { versions: 0, snapshots: 0, unfinished: 0 }, comparable = asEarlierBuild(JSON.parse(JSON.stringify(built)), seen) as typeof built;
    expect(Math.min(seen.versions, seen.snapshots, seen.unfinished)).toBeGreaterThan(0);
    // Compare sections first, so that a difference names the contract that moved.
    for (const key of Object.keys(frozen)) expect(comparable[key]).toEqual(frozen[key]);
    expect(JSON.stringify(comparable)).toBe(JSON.stringify(frozen));
  });

  test("rows that an earlier build saved still read, compare, export and report identically", () => {
    const db = getDrizzleDb().$client;
    for (const [table, rows] of [["evaluation_datasets", frozen.rows.datasets], ["evaluation_revisions", frozen.rows.revisions], ["evaluation_experiments", frozen.rows.experiments]] as const) {
      for (const row of rows) {
        const columns = Object.keys(row);
        db.query(`INSERT INTO ${table}(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`).run(...Object.values(row) as string[]);
      }
    }
    const service = createEvaluationService();
    try { expect(JSON.stringify(readFrozenResults(service, frozen.datasetId, frozen.ids)).replaceAll("| Cost (USD) |", "| Reported cost (USD) |")).toBe(JSON.stringify(frozen.readings)); }
    finally { service.close(); }
  });
});
