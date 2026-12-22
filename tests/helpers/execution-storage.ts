import { readFileSync } from "node:fs";

// Isolated SQLite fixtures install the same tables, checks and triggers as the local daemon.
export const EXECUTION_STORAGE_SQL = readFileSync(new URL("../../drizzle/0016_dataset_execution.sql", import.meta.url), "utf8");
