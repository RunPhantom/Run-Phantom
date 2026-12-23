import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs, { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeConfiguredCodexHooks } from "../src/coding-hooks/codex-install";
import { runUninstall, type RunUninstallOptions } from "../src/uninstall";

const TEST_TIMEOUT_MS = 60_000;
const priorDatabase = process.env.RUNPHANTOM_DB_PATH;
let home: string;
let child: Bun.Subprocess;

const file = (name: string) => path.join(home, ".runphantom", name);
const binary = () => file(path.join("bin", "runphantom"));

beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "runphantom-uninstall-")));
  mkdirSync(path.dirname(binary()), { recursive: true, mode: 0o700 });
  process.env.RUNPHANTOM_DB_PATH = path.join(home, "absent.db");
  for (const name of ["runphantom.db", "runphantom.log", "runphantom.port", path.join("bin", "runphantom")]) writeFileSync(file(name), "");
});
afterEach(async () => {
  child.kill("SIGKILL");
  await child.exited;
  if (priorDatabase === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = priorDatabase;
  rmSync(home, { recursive: true, force: true });
}, TEST_TIMEOUT_MS);

async function record(...args: string[]): Promise<void> {
  const running = Bun.spawn([process.execPath, "-e", "console.log(1); setInterval(() => {}, 1000)", ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  child = running;
  // Linux can report an empty command line until the new program has started.
  await running.stdout.getReader().read();
  writeFileSync(file("runphantom.pid"), String(child.pid));
}
const uninstall = (dryRun = false, runCommand: RunUninstallOptions["runCommand"] = () => ({ status: 1 })) => runUninstall({
  homeDir: home, cwd: home, wipe: true, dryRun, execPath: binary(), platform: "linux", runCommand,
});

test("uninstall leaves a pid it cannot confirm, and all state, alone", async () => {
  // It looks like a daemon, but it started after the record was written.
  await record("serve");
  utimesSync(file("runphantom.pid"), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  for (const dryRun of [false, true]) {
    const result = await uninstall(dryRun);
    expect(child.exitCode ?? child.signalCode).toBeNull();
    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toContain(`pid ${child.pid} could not be confirmed`);
    for (const name of ["runphantom.pid", "runphantom.port", "runphantom.db", "runphantom.log"]) expect(existsSync(file(name))).toBe(true);
    expect(existsSync(binary())).toBe(true);
  }
}, TEST_TIMEOUT_MS);

test("uninstall completes beside a program that took over the recorded pid, and leaves it alone", async () => {
  await record();
  const result = await uninstall();
  expect(child.exitCode ?? child.signalCode).toBeNull();
  expect(result.failures).toEqual([]);
  for (const name of ["runphantom.pid", "runphantom.port", "runphantom.db"]) expect(existsSync(file(name))).toBe(false);
}, TEST_TIMEOUT_MS);

test("uninstall still stops the recorded daemon and wipes its state", async () => {
  await record("serve");
  const result = await uninstall();
  expect(result.removed).toContain(`stopped Run Phantom daemon pid ${child.pid}`);
  for (const name of ["runphantom.pid", "runphantom.port", "runphantom.db", "runphantom.log"]) expect(existsSync(file(name))).toBe(false);
  expect(existsSync(binary())).toBe(false);
}, TEST_TIMEOUT_MS);

for (const [name, ms, ok, service] of [["waits for files that stay open for a moment after the daemon ended", 1_000, true, false], ["stops a login service that uses the database after the recorded daemon ended", 60_000, true, true], ["keeps a database that another daemon still uses after the recorded one ended", 60_000, false, false]] as const) test(`uninstall ${name}`, async () => {
  await record("serve");
  const holder = Bun.spawn([process.execPath, "-e", `const { Database } = require("bun:sqlite"); const lock = new Database(${JSON.stringify(`${file("runphantom.db")}.hook-owner.lock`)}, { create: true }); lock.exec("BEGIN EXCLUSIVE"); console.log(1); setTimeout(() => process.exit(), ${ms})`], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  try {
    await holder.stdout.getReader().read();
    const result = await uninstall(false, (_command, args) => { if (service && args.includes("stop")) holder.kill("SIGKILL"); return { status: service ? 0 : 1 }; });
    expect(result.removed).toContain(`stopped Run Phantom daemon pid ${child.pid}`);
    expect(result.ok, result.failures.join("\n")).toBe(ok); expect(existsSync(file("runphantom.db"))).toBe(!ok);
    if (!ok) expect(result.failures.join("\n")).toContain(`still using ${file("runphantom.db")}`);
  } finally { holder.kill("SIGKILL"); await holder.exited; }
}, TEST_TIMEOUT_MS);

for (const [name, ms, ok] of [["waits for a database that stays locked for a moment after the daemon ended", 1_000, true], ["keeps a database that stays locked, and says why", 60_000, false]] as const) test(`uninstall ${name}`, async () => {
  await record("serve");
  const database = file("runphantom.db"); process.env.RUNPHANTOM_DB_PATH = database;
  const holder = Bun.spawn([process.execPath, "-e", `const { Database } = require("bun:sqlite"); const db = new Database(${JSON.stringify(database)}); db.exec("CREATE TABLE kept(id)"); db.exec("BEGIN EXCLUSIVE"); console.log(1); setTimeout(() => process.exit(), ${ms})`], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  try {
    await holder.stdout.getReader().read();
    const result = await uninstall();
    expect(result.ok, result.failures.join("\n")).toBe(ok); expect(existsSync(database)).toBe(!ok);
    if (!ok) expect(result.failures.join("\n")).toContain("failed to revoke owned Claude hook installations (SQLITE_BUSY)");
  } finally { holder.kill("SIGKILL"); await holder.exited; }
}, TEST_TIMEOUT_MS);

test("uninstall keeps the database of a daemon that started while it waited", async () => {
  await record("serve");
  const database = file("runphantom.db"); process.env.RUNPHANTOM_DB_PATH = database;
  // It updates the database as it starts, takes the lock of a daemon and goes on running.
  const started = Bun.spawn([process.execPath, "-e", `const { Database } = require("bun:sqlite"); const db = new Database(${JSON.stringify(database)}); db.exec("CREATE TABLE kept(id)"); db.exec("BEGIN EXCLUSIVE"); console.log(1);
    setTimeout(() => { globalThis.lock = new Database(${JSON.stringify(`${database}.hook-owner.lock`)}, { create: true }); lock.exec("BEGIN EXCLUSIVE"); db.exec("COMMIT"); db.close(); setInterval(() => {}, 1000); }, 1000)`], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  try {
    await started.stdout.getReader().read();
    const result = await uninstall();
    expect(started.exitCode ?? started.signalCode).toBeNull();
    expect(existsSync(database), result.removed.join("\n")).toBe(true); expect(existsSync(binary())).toBe(true);
    expect(result.ok).toBe(false); expect(result.failures.join("\n")).toContain(`still using ${database}`);
  } finally { started.kill("SIGKILL"); await started.exited; }
}, TEST_TIMEOUT_MS);

test("uninstall keeps the database of a daemon that is still updating it", async () => {
  await record("serve");
  const database = file("runphantom.db"), other = path.join(home, "hold.ts");
  // The update of an old database takes as long as this transaction. The daemon has not started to listen by then.
  const holder = Bun.spawn([process.execPath, "-e", `const { Database } = require("bun:sqlite"); const db = new Database(${JSON.stringify(database)}); db.exec("BEGIN IMMEDIATE"); console.log(1); setInterval(() => {}, 1000)`], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  await holder.stdout.getReader().read();
  writeFileSync(other, `import { createServer } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/server"))}; console.log(1); await createServer(0);`);
  const starting = Bun.spawn([process.execPath, "--no-env-file", other], { env: { ...process.env, HOME: home, USERPROFILE: home, RUNPHANTOM_DB_PATH: database, RUNPHANTOM_SECRET_STORE_PATH: path.join(home, "secrets.json") }, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  try {
    await starting.stdout.getReader().read();
    await Bun.sleep(500);
    const result = await uninstall();
    expect(starting.exitCode ?? starting.signalCode).toBeNull();
    expect(existsSync(database), result.removed.join("\n")).toBe(true); expect(existsSync(binary())).toBe(true);
    expect(result.ok).toBe(false); expect(result.failures.join("\n")).toContain(`still using ${database}`);
  } finally { for (const process of [starting, holder]) { process.kill("SIGKILL"); await process.exited; } }
}, TEST_TIMEOUT_MS);

test("no daemon can start to use the database while uninstall deletes it", async () => {
  await record("serve");
  const attempts: string[] = [], read = fs.readdirSync;
  // The last files to go are looked up in the folder, so the database has just been deleted by then.
  const spy = spyOn(fs, "readdirSync").mockImplementation(((...args: Parameters<typeof read>) => {
    if (String(args[0]) === path.join(home, ".runphantom")) {
      const lock = new Database(`${file("runphantom.db")}.hook-owner.lock`, { create: true });
      try { lock.exec("PRAGMA busy_timeout=0"); lock.exec("BEGIN EXCLUSIVE"); attempts.push("started"); } catch (error) { attempts.push((error as { code: string }).code); } finally { lock.close(); }
    }
    return read(...args);
  }) as typeof read);
  try { expect((await uninstall()).failures).toEqual([]); } finally { spy.mockRestore(); }
  expect(attempts).toEqual(["SQLITE_BUSY"]);
  expect(existsSync(path.join(home, ".runphantom"))).toBe(false);
}, TEST_TIMEOUT_MS);

test("uninstall names a damaged lock file, because a second try alone cannot help", async () => {
  await record("serve");
  const lock = `${file("runphantom.db")}.hook-owner.lock`;
  writeFileSync(lock, "damaged ".repeat(200));
  const result = await uninstall();
  expect(result.ok).toBe(false); expect(existsSync(file("runphantom.db"))).toBe(true);
  expect(result.failures.join("\n")).toContain(`delete ${lock}`);
}, TEST_TIMEOUT_MS);

test("uninstall stops a login service beside a dead pid before it judges the port", async () => {
  await record();
  child.kill("SIGKILL");
  await child.exited;
  const service = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ service: "runphantom", pid: process.pid }) });
  writeFileSync(file("runphantom.port"), String(service.port));
  const result = await uninstall(false, (_command, args) => {
    if (args.includes("stop")) void service.stop(true);
    return { status: 0 };
  });
  await service.stop(true);
  expect(result.failures).toEqual([]);
  expect(existsSync(file("runphantom.db"))).toBe(false);
}, TEST_TIMEOUT_MS);

test("on Windows an absent Codex hook folder means nothing to remove, and an existing one is refused", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const removal = () => removeConfiguredCodexHooks(home).catch((error: Error) => error.message);
  await record();
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    expect(await removal()).toBe(0);
    mkdirSync(file("codex-hooks"), { mode: 0o700 });
    expect(await removal()).toContain("private_filesystem_profile_unavailable");
  } finally { Object.defineProperty(process, "platform", platform); }
}, TEST_TIMEOUT_MS);
