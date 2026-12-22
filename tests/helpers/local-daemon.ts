import { realpathSync } from "node:fs";
import path from "node:path";
import { acquireCodingHookOwner } from "../../src/coding-hooks/owner";
import { closeDb } from "../../src/db";
import type { createServer } from "../../src/server";

export type LocalDaemon = Awaited<ReturnType<typeof createServer>>;

/**
 * Runs the daemon's own shutdown, then proves it gave up its profile so the directory can be removed.
 *
 * Never gate this on `server.listening`: Bun's closeAllConnections() also stops the listener, so a teardown that called
 * it first skipped shutdown and left both owner locks open. POSIX unlinks open files; Windows refuses with EBUSY.
 */
export async function closeLocalDaemon(daemon: LocalDaemon | undefined, databasePath: string): Promise<void> {
  if (!daemon) { closeDb(); return; }
  await daemon.close();
  const owned = path.join(realpathSync(path.dirname(databasePath)), path.basename(databasePath));
  for (const namespace of ["coding-hooks", "prompt-comparisons"] as const) await (await acquireCodingHookOwner(owned, undefined, namespace)).release();
}
