import { Database } from "bun:sqlite";
import path from "node:path";
import { migrateDatabase } from "../../src/db/migrate";

export const MIGRATIONS = path.resolve(import.meta.dir, "../../drizzle");

/** Applies migrations with the connection settings src/db.ts uses. Without them 0003 fails on any SQLite that reparses views on rename. */
export function applyMigrations(db: Database, folder = MIGRATIONS): Database {
  db.exec("PRAGMA legacy_alter_table=ON; PRAGMA foreign_keys=OFF");
  try { migrateDatabase(db, folder); }
  finally { db.exec("PRAGMA foreign_keys=ON; PRAGMA legacy_alter_table=OFF"); }
  return db;
}
