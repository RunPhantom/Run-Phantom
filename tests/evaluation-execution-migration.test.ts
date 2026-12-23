import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { migrateDatabase } from "../src/db/migrate";
import { EXECUTION_STORAGE_SQL } from "./helpers/execution-storage";
import { upgradedCatalogSql } from "./helpers/saved-rows";

const migrations = path.resolve(import.meta.dir, "../drizzle");

test("execution migration preserves the previous catalog and rolls back an incomplete suffix", () => {
  const root = mkdtempSync(path.join(tmpdir(), "execution-upgrade-"));
  const db = new Database(path.join(root, "owner.db"));
  try {
    const journal = JSON.parse(readFileSync(path.join(migrations, "meta/_journal.json"), "utf8"));
    const prefix = journal.entries.slice(0, 16);
    expect(prefix.at(-1).tag).toBe("0015_semantic_snapshots");
    expect(journal.entries[16].tag).toBe("0016_dataset_execution");
    const target = path.join(root, "meta/_journal.json");
    mkdirSync(path.dirname(target));
    writeFileSync(target, JSON.stringify({ ...journal, entries: prefix }));
    for (const entry of prefix) copyFileSync(path.join(migrations, entry.tag + ".sql"), path.join(root, entry.tag + ".sql"));
    db.exec("PRAGMA legacy_alter_table=ON; PRAGMA foreign_keys=OFF");
    migrateDatabase(db, root);
    db.exec("PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON");
    db.exec("INSERT INTO runs (id,name,started_at,last_updated_at) VALUES ('original','Saved run',1,2)");
    db.exec("INSERT INTO evaluation_datasets VALUES ('frozen','Preserved dataset',1,0,1)");
    const catalog = () => db.query("SELECT name,sql FROM sqlite_master ORDER BY name").all() as Array<{ name: string; sql: string | null }>;
    const receipts = () => db.query("SELECT hash,created_at FROM __drizzle_migrations ORDER BY created_at").all();
    const before = catalog(), history = receipts();
    writeFileSync(target, JSON.stringify({ ...journal, entries: journal.entries.slice(0, 17) }));
    writeFileSync(path.join(root, "0016_dataset_execution.sql"), EXECUTION_STORAGE_SQL + "\n--> statement-breakpoint\nSELECT * FROM missing_execution_table;");
    expect(() => migrateDatabase(db, root)).toThrow();
    expect(catalog()).toEqual(before);
    expect(receipts()).toEqual(history);
    migrateDatabase(db, migrations);
    const names = new Set(before.map(row => row.name));
    // 0017 only adds two nullable columns at the end of this table. Everything else must be the same text.
    const upgraded = before.map(upgradedCatalogSql);
    expect(catalog().filter(row => names.has(row.name))).toEqual(upgraded);
    expect(receipts().slice(0, 16)).toEqual(history);
    expect(receipts()).toHaveLength(journal.entries.length);
    expect(db.query("SELECT name FROM runs").all()).toEqual([{ name: "Saved run" }]);
    expect(db.query("SELECT name FROM evaluation_datasets").all()).toEqual([{ name: "Preserved dataset" }]);
    expect(db.query("SELECT count(*) n FROM dataset_execution_receipts").get()).toEqual({ n: 0 });
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});
