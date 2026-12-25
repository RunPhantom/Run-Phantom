import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { childWaitMs } from "./helpers/state-wait";

const TEST_TIMEOUT_MS = childWaitMs(60_000);
let home: string, database: string, children: Bun.Subprocess[];
beforeEach(() => { home = realpathSync(mkdtempSync(path.join(tmpdir(), "runphantom-wait-"))); database = path.join(home, "runs.db"); children = []; });
afterEach(async () => {
  for (const child of children) { child.kill("SIGKILL"); await child.exited; }
  rmSync(home, { recursive: true, force: true });
}, TEST_TIMEOUT_MS);

function start(code: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", code], { env: { ...process.env, HOME: home, USERPROFILE: home, RUNPHANTOM_DB_PATH: database, RUNPHANTOM_SECRET_STORE_PATH: path.join(home, "secrets.json") }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  children.push(child);
  return child;
}
/** A daemon updates the database for this long. */
async function updating(ms: number, journal = "WAL"): Promise<void> {
  const other = start(`const { Database } = require("bun:sqlite"); const lock = new Database(${JSON.stringify(`${database}.hook-owner.lock`)}, { create: true }), db = new Database(${JSON.stringify(database)}); lock.exec("BEGIN EXCLUSIVE"); db.exec("PRAGMA journal_mode=${journal}"); db.exec("BEGIN IMMEDIATE"); console.log(1); setTimeout(() => { db.exec("COMMIT"); process.exit(); }, ${ms})`);
  await other.stdout.getReader().read();
}

for (const [name, journal] of [["updates", "WAL"], ["creates", "DELETE"]] as const) test(`a copy that starts while another one ${name} the database waits for it`, async () => {
  await updating(3_000, journal);
  const second = start(`const { getDrizzleDb } = require(${JSON.stringify(path.resolve(import.meta.dir, "../src/db"))}); console.log(getDrizzleDb().$client.query("PRAGMA busy_timeout").get().timeout)`);
  const [out, error, status] = await Promise.all([new Response(second.stdout).text(), new Response(second.stderr).text(), second.exited]);
  expect(error).toBe(""); expect(status).toBe(0);
  // Afterwards a request gives up as early as before.
  expect(out.trim()).toBe("1000");
}, TEST_TIMEOUT_MS);

test("a database that stays locked is not a reason to delete it", async () => {
  const { openingError } = await import("../src/db");
  writeFileSync(database, "");
  const holder = new Database(database), second = new Database(database);
  try {
    holder.exec("BEGIN IMMEDIATE"); second.exec("PRAGMA busy_timeout=0");
    let locked: unknown; try { second.exec("BEGIN IMMEDIATE"); } catch (error) { locked = error; }
    const message = openingError(locked, database).message;
    expect(message).toContain(database); expect(message).toContain("Nothing was changed"); expect(message).not.toContain("reset");
    expect(openingError(new Error("file is not a database"), database).message).toContain("runphantom reset");
  } finally { second.close(); holder.close(); }
});

test("a daemon that loses the race for the database is refused before it opens it", async () => {
  await updating(55_000);
  const second = start(`const { createServer } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../src/server"))}); createServer(0).then(() => process.exit(0), error => { console.log(error.reason ?? error.message); process.exit(3); })`);
  expect((await new Response(second.stdout).text()).trim()).toBe("occupied"); expect(await second.exited).toBe(3);
}, TEST_TIMEOUT_MS);

test("a daemon says at once that it waits for another program, and starts when that one is done", async () => {
  const writer = start(`const { Database } = require("bun:sqlite"); const db = new Database(${JSON.stringify(database)}); db.exec("BEGIN IMMEDIATE"); console.log(1); setInterval(() => {}, 1000)`);
  await writer.stdout.getReader().read();
  const daemon = start(`const { createServer } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../src/server"))}); createServer(0).then(() => process.exit(0), error => { console.log(error.message); process.exit(3); })`);
  const first = daemon.stderr.getReader().read().then(({ value }) => ({ said: new TextDecoder().decode(value), writing: writer.exitCode === null }));
  expect(await first).toEqual({ said: `[runphantom] waiting for another process that writes to ${database}\n`, writing: true });
  writer.kill("SIGKILL"); await writer.exited;
  expect(await daemon.exited).toBe(0);
}, TEST_TIMEOUT_MS);

test("a daemon whose database was just deleted leaves no new one behind", async () => {
  const daemon = start(`const { rmSync } = require("node:fs"); const { createServer } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../src/server"))}); const starting = createServer(0); rmSync(${JSON.stringify(database)}); starting.then(() => process.exit(0), error => { console.log(error.reason ?? error.message); process.exit(3); })`);
  expect((await new Response(daemon.stdout).text()).trim()).toBe("occupied"); expect(await daemon.exited).toBe(3);
  expect(existsSync(database)).toBe(false);
}, TEST_TIMEOUT_MS);

test("a daemon that starts while an uninstall holds the lock creates no database", async () => {
  const { holdDatabase } = await import("../src/daemon-process"), held = holdDatabase(database)!;
  try {
    const daemon = start(`const { createServer } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../src/server"))}); createServer(0).then(() => process.exit(0), error => { console.log(error.reason ?? error.message); process.exit(3); })`);
    expect((await new Response(daemon.stdout).text()).trim()).toBe("occupied"); expect(await daemon.exited).toBe(3);
    expect(existsSync(database)).toBe(false);
  } finally { held.release(); }
}, TEST_TIMEOUT_MS);

test("a daemon is refused as well when the uninstall ends just after it looked at the lock", async () => {
  const daemonProcess = path.resolve(import.meta.dir, "../src/daemon-process"), server = path.resolve(import.meta.dir, "../src/server");
  // The lock goes with the first look at the missing database that follows it.
  const daemon = start(`const fs = (await import("node:fs")).default; const { holdDatabase } = await import(${JSON.stringify(daemonProcess)}); const { createServer } = await import(${JSON.stringify(server)});
    let held = holdDatabase(${JSON.stringify(database)}); const exists = fs.existsSync; fs.existsSync = file => { const found = exists(file); if (held && file === ${JSON.stringify(database)}) { held.release(); held = null; } return found; };
    createServer(0).then(() => process.exit(0), error => { console.log(error.reason ?? error.message, held === null); process.exit(3); })`);
  expect((await new Response(daemon.stdout).text()).trim()).toBe("occupied true"); expect(await daemon.exited).toBe(3);
  expect(existsSync(database)).toBe(false);
}, TEST_TIMEOUT_MS);
