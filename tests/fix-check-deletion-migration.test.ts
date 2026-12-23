import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, getDrizzleDb } from "../src/db";

const DELETED = "This run was deleted, and what its checks read was deleted with it.";
const repeat = (runId: string) => ({ runId, status: "pass", problem: null as string | null, checks: [{ actual: `PRIVATE ${runId}` }] });

test("the upgrade repairs lists that a deletion saved as text, and removes what a later deletion could not", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "runphantom-fix-check-migration-")), databasePath = path.join(directory, "actual.db"), folder = path.join(directory, "prior"), migrations = path.resolve(import.meta.dir, "../drizzle");
  const journal = JSON.parse(readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: Array<{ idx: number; tag: string }> };
  const entries = journal.entries.filter(entry => entry.idx <= 20), originalPath = process.env.RUNPHANTOM_DB_PATH;
  let prior: Database | undefined;
  closeDb();
  try {
    mkdirSync(path.join(folder, "meta"), { recursive: true });
    writeFileSync(path.join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
    for (const { tag } of entries) copyFileSync(path.join(migrations, `${tag}.sql`), path.join(folder, `${tag}.sql`));
    prior = new Database(databasePath, { create: true });
    prior.exec("PRAGMA legacy_alter_table=ON; PRAGMA foreign_keys=OFF");
    migrate(drizzle(prior), { migrationsFolder: folder });
    for (const id of ["run", "kept"]) prior.query("INSERT INTO runs(id,name,started_at,last_updated_at) VALUES(?,?,1,1)").run(id, id);
    const add = (id: string, record: unknown) => prior!.query("INSERT INTO evaluation_fix_checks(id,operation_key,request_digest,status,run_id,record,created_at) VALUES(?,?,?,'completed','run',?,1)").run(id, id, "0".repeat(64), JSON.stringify(record));
    const verdicts = [{ runId: "gone", problem: null }, { runId: "kept", problem: null }], sound = { runId: "run", repeats: [repeat("kept")], result: { headline: "Fixed 1 of 1", repeats: [verdicts[1]] } };
    add("damaged", { runId: "run", repeats: JSON.stringify([repeat("gone"), repeat("kept")]), result: { headline: "Fixed 2 of 2", repeats: JSON.stringify(verdicts) } });
    add("sound", sound);
    prior.close(); prior = undefined;

    process.env.RUNPHANTOM_DB_PATH = databasePath;
    const read = (id: string) => JSON.parse((getDrizzleDb().$client.query("SELECT record FROM evaluation_fix_checks WHERE id=?").get(id) as { record: string }).record) as unknown;
    expect(read("damaged")).toEqual({ runId: "run", repeats: [{ ...repeat("gone"), checks: [], problem: DELETED }, repeat("kept")], result: { headline: "Fixed 2 of 2", repeats: verdicts } });
    expect(read("sound")).toEqual(sound);
  } finally {
    prior?.close(); closeDb();
    if (originalPath === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = originalPath;
    rmSync(directory, { recursive: true, force: true });
  }
});
