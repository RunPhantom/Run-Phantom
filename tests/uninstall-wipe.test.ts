import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
