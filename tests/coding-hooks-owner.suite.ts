import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { linkSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, getDrizzleDb } from "../src/db";
import { acquireCodingHookOwner, codingHookOwnerLockPath, CodingHookOwnerRefusal, startCodingHookOwner } from "../src/coding-hooks/owner";
import { CodingHookStore } from "../src/coding-hooks/store";
import { CHILD_TEST_MS, childWaitMs } from "./helpers/state-wait";

let directory: string, file: string, prior: string | undefined;
const children: ReturnType<typeof Bun.spawn>[] = [];
beforeEach(() => {
  directory = realpathSync(mkdtempSync(path.join(tmpdir(), "runphantom-f11-owner-"))); file = path.join(directory, "owner.sqlite");
  closeDb(); prior = process.env.RUNPHANTOM_DB_PATH; process.env.RUNPHANTOM_DB_PATH = file;
  getDrizzleDb(); closeDb();
});
afterEach(async () => { for (const child of children.splice(0)) { child.kill("SIGKILL"); await child.exited; } closeDb(); if (prior === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = prior; rmSync(directory, { recursive: true, force: true }); });
async function launch(dbPath = file) {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures/coding-hooks-owner-process.ts"), dbPath], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" } }); children.push(child);
  const reader = child.stdout.getReader(); let raw = "";
  const timer = setTimeout(() => child.kill("SIGKILL"), childWaitMs(2_000));
  try { while (!raw.includes("\n")) { const next = await reader.read(); if (next.done) break; raw += new TextDecoder().decode(next.value); } }
  finally { clearTimeout(timer); reader.releaseLock(); }
  return { child, receipt: JSON.parse(raw) as { status: string; reason?: string; generation?: string; source_epoch?: string; birth?: string } };
}
test("a competing actual process refuses before changing the current owner generation", async () => {
  const first = await launch(); expect(first.receipt).toMatchObject({ status: "owned" });
  const second = await launch(); expect(second.receipt.status).toBe("refused"); expect(second.receipt.reason).toBe("occupied");
  const db = new Database(file); try { expect(db.query("SELECT generation FROM coding_hook_owner").get()).toEqual({ generation: first.receipt.generation }); } finally { db.close(); }
}, CHILD_TEST_MS);
test("actual SIGKILL recovery releases the lease and creates a new birth/generation with stable source epoch", async () => {
  const first = await launch(); expect(first.receipt).toMatchObject({ status: "owned" });
  first.child.kill("SIGKILL"); await first.child.exited;
  const next = await launch(); expect(next.receipt).toMatchObject({ status: "owned" }); expect(next.receipt.birth).toMatch(/^[a-f0-9]{32}$/);
  expect(next.receipt.birth).not.toBe(first.receipt.birth); expect(next.receipt.generation).not.toBe(first.receipt.generation); expect(next.receipt.source_epoch).toBe(first.receipt.source_epoch);
}, CHILD_TEST_MS);
// Windows removes no file that is open.
if (process.platform !== "win32") test("a lock file that an uninstall deletes while it is being locked gives no ownership", async () => {
  const lockPath = codingHookOwnerLockPath(file), run = Object.getOwnPropertyDescriptor(Database.prototype, "exec")!.value as (...args: unknown[]) => Database;
  let replaced = false;
  const spy = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, ...args: unknown[]) {
    if (!replaced && this.filename === lockPath) { replaced = true; rmSync(lockPath); writeFileSync(lockPath, ""); }
    return run.apply(this, args);
  });
  // SQLite on macOS often notices by itself that its file is gone, and then refuses before the owner looks.
  const refusals = process.platform === "darwin" ? ["unavailable", "occupied"] : ["occupied"];
  try { expect(refusals).toContain(await acquireCodingHookOwner(file).then(() => "owned", (error: CodingHookOwnerRefusal) => error.reason)); } finally { spy.mockRestore(); }
  expect(replaced).toBe(true);
  await (await acquireCodingHookOwner(file)).release();
});
test("two unrelated actual database files can be owned concurrently", async () => {
  const other = path.join(directory, "other.sqlite"); process.env.RUNPHANTOM_DB_PATH = other;
  getDrizzleDb(); closeDb();
  const fixture = new Database(other); expect(fixture.query("SELECT count(*) count FROM coding_hook_owner").get()).toEqual({ count: 0 }); fixture.close();
  expect(codingHookOwnerLockPath(other)).not.toBe(codingHookOwnerLockPath(file));
  const first = await launch(), second = await launch(other); expect(first.receipt).toMatchObject({ status: "owned" }); expect(second.receipt).toMatchObject({ status: "owned" }); expect(second.receipt.birth).not.toBe(first.receipt.birth);
}, CHILD_TEST_MS);
test("an unrelated listener on the port the old hashed lease would use cannot deny ownership", async () => {
  // Formula of the former port lease: every profile on the host hashed into one shared 10000-port range.
  const port = 20000 + createHash("sha256").update("runphantom.coding-hook-owner/v1\0" + file).digest().readUInt32BE(0) % 10000;
  const unrelated = createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => { unrelated.once("error", reject); unrelated.listen({ host: "127.0.0.1", port, exclusive: true }, resolve); });
  try { expect((await launch()).receipt).toMatchObject({ status: "owned" }); }
  finally { await new Promise<void>(resolve => unrelated.close(() => resolve())); }
}, CHILD_TEST_MS);
function holdLock(lockPath: string): Database { const holder = new Database(lockPath); holder.exec("PRAGMA busy_timeout=0"); holder.exec("BEGIN EXCLUSIVE"); return holder; }
test("a held owner lock refuses without creating an owner row", async () => {
  const holder = holdLock(codingHookOwnerLockPath(file));
  try { const attempted = await launch(); expect(attempted.receipt.status).toBe("refused"); expect(attempted.receipt.reason).toBe("occupied"); const db = new Database(file); try { expect(db.query("SELECT * FROM coding_hook_owner").all()).toEqual([]); } finally { db.close(); } }
  finally { holder.close(); }
}, CHILD_TEST_MS);
test("another start that is only trying the lock does not refuse this one", async () => {
  // On its way to the exclusive lock, every start holds a shared one for a moment.
  const other = new Database(codingHookOwnerLockPath(file)); other.exec("BEGIN"); other.query("SELECT count(*) FROM sqlite_master").get();
  const timer = setTimeout(() => other.close(), 60);
  try { const lease = await acquireCodingHookOwner(file); expect(lease.isActive()).toBe(true); await lease.release(); }
  finally { clearTimeout(timer); other.close(); }
});
test("a second lease in the same process refuses, and release is idempotent and permits recovery", async () => {
  const lease = await acquireCodingHookOwner(file); expect(lease.isActive()).toBe(true);
  let error: unknown; try { await acquireCodingHookOwner(file); } catch (caught) { error = caught; } expect((error as CodingHookOwnerRefusal).reason).toBe("occupied"); expect(lease.isActive()).toBe(true);
  const first = lease.release(); expect(lease.isActive()).toBe(false); expect(lease.release()).toBe(first); await first;
  const next = await acquireCodingHookOwner(file); expect(next.birth).not.toBe(lease.birth); await next.release();
});
test("the lock file cannot be replaced while its original lease remains active", async () => {
  const lease = await acquireCodingHookOwner(file), lockPath = codingHookOwnerLockPath(file);
  try {
    let blocked = false;
    try { renameSync(lockPath, lockPath + ".old"); }
    catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
      // SQLite can deny replacement at the Windows sharing boundary.
      blocked = true;
    }
    if (blocked) {
      expect(lease.isActive()).toBe(true);
      const refusal = await acquireCodingHookOwner(file).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(CodingHookOwnerRefusal);
      expect(refusal).toMatchObject({ reason: "occupied" });
    } else {
      writeFileSync(lockPath, "");
      expect(lease.isActive()).toBe(false);
    }
  } finally { await lease.release(); }
  const symlink = path.join(directory, "elsewhere.lock"); rmSync(lockPath); writeFileSync(symlink, ""); symlinkSync(symlink, lockPath);
  let error: unknown; try { await acquireCodingHookOwner(file); } catch (caught) { error = caught; } expect((error as CodingHookOwnerRefusal).reason).toBe("invalid_owner_path");
});
test("unowned stores stay inactive, and a released lease fences persisted policy transactions", async () => {
  const db = new Database(file);
  try {
    expect(() => new CodingHookStore(db).beginOwner()).toThrow("inactive"); expect(db.query("SELECT * FROM coding_hook_owner").all()).toEqual([]);
    const owner = await startCodingHookOwner(db); const before = JSON.stringify(db.query("SELECT * FROM coding_hook_owner").all()); await owner.close();
    expect(() => owner.store.beginOwner()).toThrow("inactive"); expect(() => owner.store.rotateOwner()).toThrow("inactive");
    expect(() => owner.store.commitInstallation("a".repeat(32), "b".repeat(32), "c".repeat(64), "d".repeat(64), "e".repeat(32))).toThrow("inactive");
    expect(JSON.stringify(db.query("SELECT * FROM coding_hook_owner").all())).toBe(before);
  } finally { db.close(); }
});
test("noncanonical, symlink and hardlink aliases cannot select another lease for the same database", async () => {
  const symlink = path.join(directory, "symlink.sqlite"), hardlink = path.join(directory, "hardlink.sqlite"); symlinkSync(file, symlink);
  for (const value of [symlink, "owner.sqlite", path.join(directory, "absent.sqlite")]) { let error: unknown; try { await acquireCodingHookOwner(value); } catch (caught) { error = caught; } expect(error).toBeInstanceOf(CodingHookOwnerRefusal); expect((error as CodingHookOwnerRefusal).reason).toBe("invalid_owner_path"); }
  linkSync(file, hardlink); expect(() => codingHookOwnerLockPath(file)).toThrow("invalid_owner_path"); expect(() => codingHookOwnerLockPath(hardlink)).toThrow("invalid_owner_path");
});
test("pre-aborted acquisition creates no lease or owner generation", async () => {
  const controller = new AbortController(); controller.abort(); let error: unknown;
  try { await acquireCodingHookOwner(file, controller.signal); } catch (caught) { error = caught; } expect(error).toBeInstanceOf(CodingHookOwnerRefusal); expect((error as CodingHookOwnerRefusal).reason).toBe("aborted");
  const lease = await acquireCodingHookOwner(file); await lease.release(); const db = new Database(file); try { expect(db.query("SELECT * FROM coding_hook_owner").all()).toEqual([]); } finally { db.close(); }
});
test("cancellation during acquisition releases the pending lock before retry", async () => {
  const controller = new AbortController(), pending = acquireCodingHookOwner(file, controller.signal); controller.abort();
  let error: unknown; try { await pending; } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(CodingHookOwnerRefusal); expect((error as CodingHookOwnerRefusal).reason).toBe("aborted");
  const next = await acquireCodingHookOwner(file); expect(next.isActive()).toBe(true); await next.release();
});
