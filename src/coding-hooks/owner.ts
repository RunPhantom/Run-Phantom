import { randomBytes } from "node:crypto";
import { lstatSync, realpathSync, type BigIntStats } from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import { PROGRAM } from "../source-paths";
import { IS_PACKAGED_RUNTIME } from "../version";
import { CodingHookStore } from "./store";

export type OwnerLeaseNamespace = "coding-hooks" | "prompt-comparisons";
const OCCUPIED_MESSAGE = `occupied: another Run Phantom process is already using this database. Press Ctrl-C where ${IS_PACKAGED_RUNTIME ? "`runphantom serve`" : "`bun run dev` or `serve`"} runs, stop a background one with \`${PROGRAM} stop\`, or set RUNPHANTOM_DB_PATH to a different file.`;
export class CodingHookOwnerRefusal extends Error { constructor(readonly reason: "invalid_owner_path" | "occupied" | "deadline" | "aborted" | "unavailable") { super(reason === "occupied" ? OCCUPIED_MESSAGE : reason); } }
export interface CodingHookOwnerLease { readonly databasePath: string; readonly lockPath: string; readonly birth: string; isActive(options?: { checkDatabase: true }): boolean; release(): Promise<void>; }

function ownerPath(value: string): { file: string; stat: BigIntStats; parent: BigIntStats } {
  try {
    if (typeof value !== "string" || !path.isAbsolute(value) || path.normalize(value) !== value || value.includes("\0") || Buffer.byteLength(value) > 4096) throw new Error();
    const file = realpathSync(value), stat = lstatSync(file, { bigint: true }), parent = lstatSync(path.dirname(file), { bigint: true });
    if (file !== value || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || !parent.isDirectory() || parent.isSymbolicLink()) throw new Error();
    return { file, stat, parent };
  } catch { throw new CodingHookOwnerRefusal("invalid_owner_path"); }
}
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const lockFile = (stat: BigIntStats) => stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n;
/**
 * The lease is an exclusive SQLite lock held for the owner's lifetime on a sidecar of the database, so the
 * kernel releases it when the process dies. A hashed loopback port was used before; every profile on the host
 * shared one port range, so an unrelated daemon or socket on a colliding port refused ownership as "occupied".
 */
export function codingHookOwnerLockPath(databasePath: string, namespace: OwnerLeaseNamespace = "coding-hooks"): string {
  if (namespace !== "coding-hooks" && namespace !== "prompt-comparisons") throw new CodingHookOwnerRefusal("invalid_owner_path");
  return ownerPath(databasePath).file + (namespace === "coding-hooks" ? ".hook-owner.lock" : ".comparison-owner.lock");
}
const CONTENTION_MS = 500;
/**
 * SQLite takes a shared lock on the way to an exclusive one, so two owners that start at the same moment can refuse each
 * other while nobody holds the lock. A lock that stays taken belongs to a live owner. The pause is random, because two
 * equal ones would meet again.
 */
async function takeLock(lock: Database, signal?: AbortSignal): Promise<void> {
  for (const deadline = performance.now() + CONTENTION_MS; ;) {
    try { lock.exec("PRAGMA busy_timeout=0"); lock.exec("BEGIN EXCLUSIVE"); return; }
    catch (error) {
      if ((error as { code?: string }).code !== "SQLITE_BUSY") throw new CodingHookOwnerRefusal("unavailable");
      if (performance.now() >= deadline) throw new CodingHookOwnerRefusal("occupied");
    }
    await new Promise(resolve => setTimeout(resolve, 5 + Math.random() * 45));
    if (signal?.aborted) throw new CodingHookOwnerRefusal("aborted");
  }
}
export async function acquireCodingHookOwner(databasePath: string, signal?: AbortSignal, namespace: OwnerLeaseNamespace = "coding-hooks"): Promise<CodingHookOwnerLease> {
  const before = ownerPath(databasePath), lockPath = codingHookOwnerLockPath(before.file, namespace);
  if (signal?.aborted) throw new CodingHookOwnerRefusal("aborted");
  const existing = (() => { try { return lstatSync(lockPath, { bigint: true }); } catch { return null; } })();
  if (existing && !lockFile(existing)) throw new CodingHookOwnerRefusal("invalid_owner_path");
  let lock: Database;
  try { lock = new Database(lockPath, { create: true, readwrite: true }); } catch { throw new CodingHookOwnerRefusal("unavailable"); }
  let active = false, releasing: Promise<void> | undefined, held: BigIntStats | undefined;
  const release = (): Promise<void> => {
    active = false;
    if (releasing) return releasing;
    releasing = new Promise<void>((resolve, reject) => { try { lock.close(); resolve(); } catch { reject(new CodingHookOwnerRefusal("unavailable")); } });
    return releasing;
  };
  try {
    await takeLock(lock, signal);
    try { held = lstatSync(lockPath, { bigint: true }); } catch { throw new CodingHookOwnerRefusal("occupied"); }
    // An uninstall can delete the file while it is opened here. Then the name leads to another file, whose lock is still free.
    let second: Database | undefined;
    try { second = new Database(lockPath, { create: false, readwrite: true }); second.exec("PRAGMA busy_timeout=0"); second.exec("BEGIN EXCLUSIVE"); throw new CodingHookOwnerRefusal("occupied"); }
    catch (error) { if ((error as { code?: string }).code !== "SQLITE_BUSY") throw new CodingHookOwnerRefusal("occupied"); } finally { second?.close(); }
    if (!lockFile(held)) throw new CodingHookOwnerRefusal("invalid_owner_path");
    await new Promise<void>(resolve => setImmediate(resolve));
    const after = ownerPath(databasePath);
    if (signal?.aborted) throw new CodingHookOwnerRefusal("aborted");
    if (!same(before.stat, after.stat) || !same(before.parent, after.parent)) throw new CodingHookOwnerRefusal("invalid_owner_path");
    active = true;
    const heldLock = held;
    return Object.freeze({ databasePath: before.file, lockPath, birth: randomBytes(16).toString("hex"), isActive: (options?: { checkDatabase: true }) => {
      if (!active) return false;
      try {
        // A replaced lock file would let a second owner lock the new inode, so authority ends with the held one.
        if (!same(heldLock, lstatSync(lockPath, { bigint: true }))) return false;
        if (namespace === "coding-hooks" && !options?.checkDatabase) return true;
        const current = ownerPath(databasePath); return same(before.stat, current.stat) && same(before.parent, current.parent);
      } catch { return false; }
    }, release });
  } catch (error) { await release(); throw error; }
}

/** The migrated owner connection is supplied by trusted startup, never selected by callback input. */
export async function startCodingHookOwner(db: Database, signal?: AbortSignal, options: { contextTransport: boolean } = { contextTransport: false }, held?: CodingHookOwnerLease): Promise<{ store: CodingHookStore; lease: CodingHookOwnerLease; revoke(): void; close(): Promise<void> }> {
  const lease = held ?? await acquireCodingHookOwner(db.filename, signal);
  try {
    let active = true;
    const store = new CodingHookStore(db, {}, () => active && lease.isActive(), options); store.beginOwner();
    return Object.freeze({ store, lease, revoke: () => { active = false; }, close: () => { active = false; return lease.release(); } });
  } catch (error) { await lease.release(); throw error; }
}
