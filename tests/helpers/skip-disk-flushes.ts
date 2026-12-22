import type { Database } from "bun:sqlite";

/**
 * For throwaway databases whose tests commit thousands of rows or many megabytes. Only an operating system crash can
 * lose data without the flush after each commit, and no test covers one. Hosted Windows disks stall on those flushes:
 * three such tests passed 20 s in run 50973748615. The setting belongs to the connection, so repeat it after reopening.
 */
export function skipDiskFlushes(database: Database): void {
  database.exec("PRAGMA synchronous = OFF");
}
