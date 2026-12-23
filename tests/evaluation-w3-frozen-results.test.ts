import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearAll, closeDb, getDrizzleDb } from "../src/db";
import { createEvaluationService } from "../src/evaluations/service";
import { RUNPHANTOM_SECRET_STORE_PATH_ENV } from "../src/secret-store";
import { buildFrozenResults, FROZEN_RESULTS, readFrozenResults } from "./fixtures/evaluation-frozen-results";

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

describe("results saved before the third evaluation wave", () => {
  test("the same runs still give identical hashes, snapshots, verdicts, judge requests and reports", async () => {
    const built = await buildFrozenResults(), { requested } = built.snapshots;
    // The one verdict that was meant to change: a tool the model asked for, without a recorded run, no longer reads as "no tool was called".
    expect(requested.snapshot).toEqual({ ...frozen.snapshots.requested.snapshot, toolsComplete: false, unrecordedTools: ["issue_refund"],
      warnings: [expect.stringContaining("The model requested a tool that has no recorded execution (issue_refund)")], metrics: { ...frozen.snapshots.requested.snapshot.metrics, toolCalls: null } });
    built.snapshots.requested = frozen.snapshots.requested;
    // Compare sections first, so that a difference names the contract that moved.
    for (const key of Object.keys(frozen)) expect(built[key]).toEqual(frozen[key]);
    expect(JSON.stringify(built)).toBe(JSON.stringify(frozen));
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
    try { expect(JSON.stringify(readFrozenResults(service, frozen.datasetId, frozen.ids))).toBe(JSON.stringify(frozen.readings)); }
    finally { service.close(); }
  });
});
