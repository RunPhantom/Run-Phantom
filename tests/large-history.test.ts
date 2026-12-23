import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearAll, closeDb, getDbPath, getDrizzleDb } from "../src/db";
import { hasDuplicateJsonKeys } from "../src/json-keys";
import { clearRunFactsCache, prepareRunWindow, readRunWindow } from "../src/stats/run-facts";
import { listRuns, prepareRunFacets, prepareRunList, runFacets } from "../src/stats/runs-list";

let directory: string;
let previousDbPath: string | undefined;
const db = () => getDrizzleDb().$client;

beforeAll(() => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-large-history-"));
  previousDbPath = process.env.RUNPHANTOM_DB_PATH;
  closeDb();
  process.env.RUNPHANTOM_DB_PATH = path.join(directory, "runphantom.db");
});
afterAll(() => {
  closeDb();
  if (previousDbPath === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previousDbPath;
  rmSync(directory, { recursive: true, force: true });
});

const RUNS = 600;
const id = (index: number) => `run-${String(index).padStart(4, "0")}`;

beforeEach(() => {
  clearAll();
  clearRunFactsCache();
  db().transaction(() => {
    const run = db().query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,'agent',?,?)");
    const span = db().query("INSERT INTO spans(run_id,id,name,span_type,status,input_payload,start_time_ms,end_time_ms) VALUES(?,?,?,?,'OK','question',?,?)");
    for (let index = 0; index < RUNS; index++) {
      // Groups of seven share a start and groups of five an end, so pages also break inside ties.
      const started = 1_000 + Math.floor(index / 7), updated = 5_000 + Math.floor(((index * 37) % RUNS) / 5);
      run.run(id(index), started, updated);
      span.run(id(index), "root", "agent", "AGENT_ROOT", started, updated);
      span.run(id(index), "llm", "chat", "LLM_GENERATION", started, updated);
    }
  })();
});

/** Runs whose spans were read while `read` ran, and every statement it sent. */
function observe(read: () => unknown): { runsRead: string[]; statements: string[] } {
  const client = db(), query = client.query.bind(client);
  const runsRead: string[] = [], statements: string[] = [];
  const spy = spyOn(client, "query").mockImplementation(((sql: string) => {
    statements.push(sql);
    const statement = query(sql);
    if (!/FROM spans WHERE run_id IN/.test(sql)) return statement;
    return { all: (...ids: string[]) => { runsRead.push(...ids); return statement.all(...ids); } };
  }) as typeof client.query);
  try { read(); } finally { spy.mockRestore(); }
  return { runsRead, statements };
}

describe("the run list over a long history", () => {
  test("a page in time order reads the spans of its own runs only", () => {
    const page = observe(() => listRuns(db(), getDbPath(), { limit: "10" }));
    expect(page.runsRead).toHaveLength(11); // The page and the one run that shows there is another page.
    const { nextCursor } = listRuns(db(), getDbPath(), { limit: "10" });
    expect(observe(() => listRuns(db(), getDbPath(), { limit: "10", cursor: nextCursor! })).runsRead.length).toBeLessThanOrEqual(11);
  });

  test("the page is found through the last-updated index, and no statement scans spans", () => {
    const { statements } = observe(() => { listRuns(db(), getDbPath(), { limit: "10" }); runFacets(db(), getDbPath()); });
    const plans = statements.filter(sql => /\bFROM (runs|spans)\b/.test(sql)).map(sql => ({
      sql, plan: (db().query(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split("?").length - 1).fill(1)) as { detail: string }[]).map(row => row.detail),
    }));
    expect(plans.find(({ sql }) => sql.includes("ORDER BY r.last_updated_at"))!.plan).toContain("SCAN r USING INDEX idx_runs_last_updated");
    for (const { sql, plan } of plans) expect({ sql, scansSpans: plan.some(step => /^SCAN (s|s2|p|spans)\b/.test(step)) }).toEqual({ sql, scansSpans: false });
  });

  test("a read that needs every run reads each run's spans once, then only those of the runs that changed", () => {
    expect(observe(() => runFacets(db(), getDbPath())).runsRead).toHaveLength(RUNS);
    db().run("UPDATE spans SET status='ERROR' WHERE run_id=? AND id='llm'", [id(3)]);
    db().run("UPDATE runs SET name='renamed' WHERE id=?", [id(4)]);
    const failed = observe(() => listRuns(db(), getDbPath(), { status: "completed_with_errors" }));
    expect(failed.runsRead).toEqual([id(3)]);
    expect(failed.statements.filter(sql => /\bJOIN spans\b/.test(sql) && !sql.includes("r.id IN"))).toEqual([]);
    expect(listRuns(db(), getDbPath(), { status: "completed_with_errors" }).runs.map(run => run.id)).toEqual([id(3)]);
    expect(observe(() => listRuns(db(), getDbPath(), { q: "renamed" })).runsRead).toEqual([]);
  });

  test("the first full read is prepared in slices that let other work run, and leaves nothing to compute", async () => {
    let turns = 0, largest = 0, preparing = true;
    const client = db(), query = client.query.bind(client);
    const spy = spyOn(client, "query").mockImplementation(((sql: string) => {
      const statement = query(sql);
      return /FROM spans WHERE run_id IN/.test(sql) ? { all: (...ids: string[]) => { largest = Math.max(largest, ids.length); return statement.all(...ids); } } : statement;
    }) as typeof client.query);
    const other = (async () => { while (preparing) { await new Promise<void>(resolve => setImmediate(resolve)); turns++; } })();
    try { await prepareRunFacets(db(), getDbPath()); } finally { preparing = false; spy.mockRestore(); }
    await other;
    expect(largest).toBe(20);
    expect(turns).toBeGreaterThanOrEqual(RUNS / 20 - 1);
    expect(observe(() => { runFacets(db(), getDbPath()); listRuns(db(), getDbPath(), { status: "failed" }); }).runsRead).toEqual([]);
  });

  test("preparing skips what is known, stops when nobody waits, and never hides a write made meanwhile", async () => {
    let checks = 0;
    await prepareRunWindow(db(), getDbPath(), "1 = 1", [], () => ++checks > 3);
    expect(observe(() => runFacets(db(), getDbPath())).runsRead).toHaveLength(RUNS - 60);
    clearRunFactsCache();
    const prepared = prepareRunList(db(), getDbPath(), { status: "completed_with_errors" });
    db().run("UPDATE spans SET status='ERROR' WHERE run_id=? AND id='llm'", [id(RUNS - 1)]);
    db().run("DELETE FROM spans WHERE run_id=?", [id(5)]);
    db().run("DELETE FROM runs WHERE id=?", [id(5)]);
    await prepared;
    const { runs } = listRuns(db(), getDbPath(), { status: "completed_with_errors" });
    expect(runs.map(run => run.id)).toEqual([id(RUNS - 1)]);
    expect(listRuns(db(), getDbPath(), { q: id(5) }).total).toBe(0);
    let calls = 0;
    await prepareRunList(db(), getDbPath(), { limit: "10" }, () => { calls++; return false; });
    expect(calls).toBe(0); // The default page reads only its own runs, so there is nothing to prepare.
  });

  test("time order pages are exactly the full ordering, through ties, bounds and both directions", () => {
    for (const sort of ["last_updated_at", "started_at"] as const) for (const order of ["asc", "desc"] as const) for (const bounds of [{}, { since: "1020", until: "1060" }]) {
      const direction = order === "asc" ? 1 : -1;
      const expected = readRunWindow(db(), getDbPath(), "1 = 1", [])
        .filter(row => !("since" in bounds) || (row.started_at >= 1_020 && row.started_at < 1_060))
        .sort((a, b) => ((a[sort] - b[sort]) || (a.id < b.id ? -1 : 1)) * direction).map(row => row.id);
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page = listRuns(db(), getDbPath(), { ...bounds, sort, order, limit: "33", ...(cursor ? { cursor } : {}) });
        expect(page.total).toBe(expected.length);
        expect(page.hasMore).toBe(seen.length + page.runs.length < expected.length);
        expect(page.nextCursor === null).toBe(!page.hasMore);
        seen.push(...page.runs.map(run => run.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect({ sort, order, bounds, seen }).toEqual({ sort, order, bounds, seen: expected });
    }
  });
});

describe("duplicate JSON keys", () => {
  test("are found through escapes, nesting and whitespace, and never inside a string", () => {
    const cases: Array<[string, boolean]> = [
      ['{"a":1,"a":2}', true], ['{"a":1,"\\u0061":2}', true], ['{"a" \n: 1, "a"\t:2}', true], ['[{"a":{"b":1,"b":2}}]', true],
      ['{"a":{"a":1},"b":{"a":1}}', false], ['{"a":"\\"a\\":1","b":"{\\"a\\":1,\\"a\\":2}"}', false], ['{"a\\\\":1,"a":2}', false], ['{"a\\\\":1,"a\\\\":2}', true],
      [`{"a":"${"x\\\\".repeat(2_000)}","b":1}`, false], [`{"a":"${"\\\"".repeat(2_000)}","a":1}`, true], ['["a","a"]', false], ['{"a', false], ['{"a\\', false],
    ];
    for (const [text, expected] of cases) expect({ text: text.slice(0, 60), duplicate: hasDuplicateJsonKeys(text) }).toEqual({ text: text.slice(0, 60), duplicate: expected });
  });
});
