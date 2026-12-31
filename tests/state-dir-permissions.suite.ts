import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = mkdtempSync(path.join(tmpdir(), "rp-state-dir-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test.skipIf(process.platform === "win32")("a new state folder is private to the owner", async () => {
  const dbPath = path.join(root, "fresh", ".runphantom", "runphantom.db");
  const child = Bun.spawn([process.execPath, "-e", `const { getDrizzleDb, closeDb } = await import(${JSON.stringify(path.join(import.meta.dir, "..", "src", "db.ts"))}); getDrizzleDb(); closeDb();`], {
    env: { ...process.env, RUNPHANTOM_DB_PATH: dbPath },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(stderr).toBe("");
  expect(status).toBe(0);
  expect(statSync(path.dirname(dbPath)).mode & 0o777).toBe(0o700);
});

test.skipIf(process.platform === "win32").each(["missing", "open to others"])("a command that comes before the first start leaves the state folder private: %s", async before => {
  const home = mkdtempSync(path.join(root, "home-")), folder = path.join(home, ".runphantom");
  if (before !== "missing") { mkdirSync(folder); chmodSync(folder, 0o755); }
  const child = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "..", "src", "index.ts"), "replay", "register"], { cwd: home, env: { ...process.env, HOME: home }, stdout: "ignore", stderr: "ignore" });
  await child.exited;
  expect(mode(folder)).toBe(0o700);
});

test.skipIf(process.platform === "win32")("help makes no state folder", async () => {
  const home = mkdtempSync(path.join(root, "home-"));
  await Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "..", "src", "index.ts"), "start", "--help"], { cwd: home, env: { ...process.env, HOME: home }, stdout: "ignore", stderr: "ignore" }).exited;
  expect(existsSync(path.join(home, ".runphantom"))).toBe(false);
});

const dbModule = JSON.stringify(path.join(import.meta.dir, "..", "src", "db.ts"));
const mode = (file: string) => statSync(file).mode & 0o777;

/** Opens the database, reports the modes while it is open, then exits without a clean close so the WAL remains. */
async function openedModes(dbPath: string): Promise<Record<string, number>> {
  const script = `process.umask(0o022);
const { realpathSync, statSync } = await import("node:fs");
const { getDrizzleDb } = await import(${dbModule});
getDrizzleDb();
const file = realpathSync(${JSON.stringify(dbPath)});
console.log(JSON.stringify(Object.fromEntries(["", "-wal", "-shm"].map(suffix => [suffix || "db", statSync(file + suffix).mode & 0o777]))));
process.kill(process.pid, "SIGKILL");`;
  const child = Bun.spawn([process.execPath, "-e", script], {
    env: { ...process.env, RUNPHANTOM_DB_PATH: dbPath },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(stderr).toBe("");
  return JSON.parse(stdout);
}

test.skipIf(process.platform === "win32")("a database in an existing shared folder is private to the owner", async () => {
  const folder = path.join(root, "shared");
  mkdirSync(folder);
  chmodSync(folder, 0o755);
  const dbPath = path.join(folder, "traces.db");
  expect(await openedModes(dbPath)).toEqual({ db: 0o600, "-wal": 0o600, "-shm": 0o600 });
  expect(mode(folder)).toBe(0o755);
});

test.skipIf(process.platform === "win32")("opening an existing readable database makes it private", async () => {
  const folder = path.join(root, "upgraded");
  mkdirSync(folder);
  chmodSync(folder, 0o755);
  const dbPath = path.join(folder, "traces.db");
  await openedModes(dbPath);
  for (const suffix of ["", "-wal", "-shm"]) {
    expect(existsSync(dbPath + suffix)).toBe(true);
    chmodSync(dbPath + suffix, 0o644);
  }
  expect(await openedModes(dbPath)).toEqual({ db: 0o600, "-wal": 0o600, "-shm": 0o600 });
});

test.skipIf(process.platform === "win32")("a database reached through a symlink keeps its log files private", async () => {
  const folder = path.join(root, "linked");
  mkdirSync(folder);
  chmodSync(folder, 0o755);
  const target = path.join(folder, "traces.db"), link = path.join(root, "link.db");
  await openedModes(target);
  for (const suffix of ["", "-wal", "-shm"]) chmodSync(target + suffix, 0o644);
  symlinkSync(target, link);
  expect(await openedModes(link)).toEqual({ db: 0o600, "-wal": 0o600, "-shm": 0o600 });
});

/** Opens a database path that may be unusable and reports whether that worked. */
async function opens(dbPath: string): Promise<boolean> {
  const child = Bun.spawn([process.execPath, "-e", `const { getDrizzleDb, closeDb } = await import(${dbModule}); getDrizzleDb(); closeDb();`], {
    env: { ...process.env, RUNPHANTOM_DB_PATH: dbPath },
    stdout: "ignore",
    stderr: "ignore",
  });
  return (await child.exited) === 0;
}

test.skipIf(process.platform === "win32")("a database path that names a folder leaves the folder usable", async () => {
  const folder = path.join(root, "mistaken");
  for (const name of ["", ".db", ".db-wal", ".db-shm"]) {
    mkdirSync(folder + name);
    chmodSync(folder + name, 0o755);
  }
  expect(await opens(folder)).toBe(false);
  expect(await opens(`${folder}.db`)).toBe(false);
  for (const name of ["", ".db", ".db-wal", ".db-shm"]) expect(mode(folder + name)).toBe(0o755);
});

test.skipIf(process.platform === "win32")("a write-protected database is not made writable", async () => {
  const dbPath = path.join(root, "protected.db");
  expect(await opens(dbPath)).toBe(true);
  chmodSync(dbPath, 0o444);
  await opens(dbPath);
  expect(mode(dbPath)).toBe(0o400);
});

test.skipIf(process.platform === "win32")("a database path that names another file leaves that file alone", async () => {
  const script = path.join(root, "script.sh");
  writeFileSync(script, "#!/bin/sh\necho this file is not a database, and is long enough for SQLite to say so\n".repeat(4));
  chmodSync(script, 0o755);
  expect(await opens(script)).toBe(false);
  expect(mode(script)).toBe(0o755);
});

test.skipIf(process.platform === "win32")("a file that a log name links to keeps its mode", async () => {
  const other = path.join(root, "other.txt"), dbPath = path.join(root, "linked-log.db");
  writeFileSync(other, "");
  chmodSync(other, 0o644);
  symlinkSync(other, `${dbPath}-wal`);
  await opens(dbPath);
  expect(mode(other)).toBe(0o644);
  expect(mode(dbPath)).toBe(0o600);
});
