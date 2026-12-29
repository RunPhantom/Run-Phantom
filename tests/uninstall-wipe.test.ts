import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runUninstall } from "../src/uninstall";

const KEY = "sk-synthetic-key-for-this-test", STORE = "RUNPHANTOM_SECRET_STORE_PATH", prior = process.env[STORE];
let home: string;
const file = (...parts: string[]) => path.join(home, ".runphantom", ...parts);
const write = (...parts: string[]) => { const target = file(...parts); mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 }); writeFileSync(target, parts.at(-1) === "secrets.json" ? JSON.stringify({ openai_api_key: KEY }) : "x"); };
const uninstall = (wipe: boolean, dryRun = false) => runUninstall({ homeDir: home, cwd: home, wipe, dryRun, execPath: file("bin", "runphantom"), platform: "linux", runCommand: () => ({ status: 0 }) });

beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "rp-uninstall-wipe-")));
  delete process.env[STORE];
  for (const name of ["secrets.json", "agent-provider.json", "local-judge.json", "dataset-execution-policy.json", "active-workspace.json", "replay-shop.log", ".secrets.json.123.abc.tmp"]) write(name);
  const database = new Database(file("runphantom.db")); database.exec("CREATE TABLE runs (id TEXT)"); database.close();
  for (const name of ["hook-owner", "comparison-owner"]) writeFileSync(file(`runphantom.db.${name}.lock`), ""); // As a daemon leaves them.
  write("ui-cache", "1.0.0", "index.html"); write("browser-artifacts", "page.png"); write("bin", "runphantom");
});
afterEach(() => { if (prior === undefined) delete process.env[STORE]; else process.env[STORE] = prior; rmSync(home, { recursive: true, force: true }); });

test("a wipe deletes the saved provider keys and every other local file", async () => {
  expect((await uninstall(true, true)).removed.join("\n")).toContain(file("secrets.json"));
  expect(existsSync(file("secrets.json"))).toBe(true);
  const result = await uninstall(true);
  expect(result.failures).toEqual([]);
  expect(result.removed.join("\n")).toContain(file("secrets.json"));
  expect(existsSync(file())).toBe(false);
}, 60_000);

test("without a wipe the keys stay, and the output says where", async () => {
  const result = await uninstall(false);
  expect(readFileSync(file("secrets.json"), "utf8")).toContain(KEY);
  expect(result.warnings.join("\n")).toContain(`kept your saved provider keys in ${file("secrets.json")}`);
  expect([...result.warnings, ...result.removed].join("\n")).not.toContain(KEY);
}, 60_000);

test("a wipe names what it leaves: keys in a file that the person chose, and the data of the team service", async () => {
  const custom = path.join(home, "my-keys.json");
  writeFileSync(custom, JSON.stringify({ openai_api_key: KEY }));
  process.env[STORE] = custom;
  write("team", "team.db");
  const { warnings } = await uninstall(true);
  expect(existsSync(custom) && existsSync(file("team", "team.db"))).toBe(true);
  expect(existsSync(file("secrets.json"))).toBe(false);
  expect(warnings.join("\n")).toContain(`kept your saved provider keys in ${custom}`);
  expect(warnings.join("\n")).toContain(`kept the data of the team service in ${file("team")}`);
}, 60_000);

test("removes the program from the folder that the README names, and says where any other one is", async () => {
  const run = (execPath: string) => runUninstall({ homeDir: home, cwd: home, execPath, platform: "linux", runCommand: () => ({ status: 0 }) });
  const documented = path.join(home, ".local", "bin", "runphantom"), elsewhere = path.join(home, "tools", "runphantom");
  for (const target of [documented, elsewhere]) { mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, "x"); }
  expect((await run(documented)).removed).toContain(`removed Run Phantom binary: ${documented}`);
  expect(existsSync(documented)).toBe(false);
  expect((await run(elsewhere)).warnings.join("\n")).toContain(`kept the program ${elsewhere}`);
  expect(existsSync(elsewhere)).toBe(true);
  expect((await run(process.execPath)).warnings.join("\n")).not.toContain("kept the program");
}, 60_000);

test("leaves no link to a deleted skill, and a dry run names each path once", async () => {
  const shared = path.join(home, ".agents", "skills", "instrument-agent"), link = path.join(home, ".claude", "skills", "instrument-agent");
  mkdirSync(shared, { recursive: true }); mkdirSync(path.dirname(link), { recursive: true }); symlinkSync(shared, link, "junction");
  const now = new Date().toISOString();
  writeFileSync(file("install-registry.json"), JSON.stringify({ version: 1, installs: ["claude-code", "codex", "cursor"].map(agent => ({ id: `local:${agent}:${home}`, agent, scope: "local", cwd: home, installer: "agent-install", runPhantomVersion: "1", installedAt: now, updatedAt: now })) }));
  const planned = (await uninstall(false, true)).removed.filter(item => item.includes("instrument-agent"));
  expect(planned.map(item => item.split(": ").at(-1))).toEqual([shared, link]);
  await uninstall(false);
  expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
}, 60_000);

test("a link never leads uninstall to a program outside its own folders", async () => {
  const run = (execPath: string, dryRun = false) => runUninstall({ homeDir: home, cwd: home, execPath, dryRun, platform: "linux", runCommand: () => ({ status: 0 }) });
  rmSync(file("bin"), { recursive: true });
  const cellar = path.join(home, "brew", "Cellar", "runphantom", "1.0", "bin", "runphantom"), link = path.join(home, ".local", "bin", "runphantom");
  for (const target of [cellar, link]) mkdirSync(path.dirname(target), { recursive: true });
  for (const target of [cellar, `${cellar}.prev`]) writeFileSync(target, "x");
  for (const execPath of [link, cellar]) {
    symlinkSync(cellar, link);
    expect((await run(execPath, true)).removed.join("\n")).toContain(`would remove link to the Run Phantom binary: ${link}`);
    const result = await run(execPath);
    expect(result.warnings.join("\n")).toContain(`kept the program ${cellar}`);
    expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
    expect([cellar, `${cellar}.prev`].map(target => existsSync(target))).toEqual([true, true]);
  }
}, 60_000);

test("removes the program and the link to it, and names another copy", async () => {
  const own = file("bin", "runphantom"), other = path.join(home, ".local", "bin", "runphantom");
  mkdirSync(path.dirname(other), { recursive: true }); symlinkSync(own, other);
  await uninstall(false);
  expect([own, other].map(target => lstatSync(target, { throwIfNoEntry: false }))).toEqual([undefined, undefined]);
  write("bin", "runphantom"); writeFileSync(other, "x");
  expect((await uninstall(false)).warnings.join("\n")).toContain(`kept ${other}, because it is not the program that runs now`);
  expect([own, other].map(target => existsSync(target))).toEqual([false, true]);
}, 60_000);

test("names the runs in a database that the person chose, and leaves no empty folders of hooks", async () => {
  const chosen = path.join(home, "elsewhere.db"), before = process.env.RUNPHANTOM_DB_PATH;
  const database = new Database(chosen); database.exec("CREATE TABLE runs (id TEXT)"); database.close();
  for (const folder of [["coding-hooks", "claude"], ["codex-hooks"]]) mkdirSync(file(...folder), { recursive: true, mode: 0o700 });
  process.env.RUNPHANTOM_DB_PATH = chosen;
  try { for (const wipe of [false, true]) expect((await uninstall(wipe)).warnings.join("\n")).toContain(`kept your runs and test cases in ${chosen}, which RUNPHANTOM_DB_PATH names`); }
  finally { if (before === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = before; }
  expect(existsSync(chosen)).toBe(true);
  expect(existsSync(file())).toBe(false);
}, 60_000);
