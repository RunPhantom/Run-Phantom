import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { acquireCodingHookOwner } from "../src/coding-hooks/owner";

test.skipIf(process.platform === "win32")("execution lease checks the database and its directory even if the sidecar still matches", async () => {
  const home = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-execution-owner-"));
  const parent = path.join(home, "profile"), db = path.join(parent, "fixture.db");
  mkdirSync(parent);
  writeFileSync(db, "");
  const lease = await acquireCodingHookOwner(db);
  try {
    const current = () => lease.isActive({ checkDatabase: true });
    expect(current()).toBe(true);
    renameSync(db, db + ".original");
    writeFileSync(db, "");
    expect(lease.isActive()).toBe(true);
    expect(current()).toBe(false);
    renameSync(db + ".original", db);
    expect(current()).toBe(true);
    renameSync(parent, parent + ".original");
    mkdirSync(parent);
    for (const file of [db, lease.lockPath]) renameSync(path.join(parent + ".original", path.basename(file)), file);
    expect(lease.isActive()).toBe(true);
    expect(current()).toBe(false);
  } finally { await lease.release(); rmSync(home, { recursive: true, force: true }); }
});

test("real daemon binds permission to a local endpoint, recovers without replay and fences clear and shutdown", async () => {
  const home = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-execution-daemon-"));
  const child = spawn(process.execPath, ["--no-env-file", path.resolve(import.meta.dir, "fixtures/execution-runtime-control.ts")], {
    cwd: path.resolve(import.meta.dir, ".."), env: {
      HOME: home, USERPROFILE: home, PATH: process.env.PATH, RUNPHANTOM_DB_PATH: path.join(home, "db", "fixture.db"),
      RUNPHANTOM_SECRET_STORE_PATH: path.join(home, "secrets.json"), RUNPHANTOM_CLAUDE_CLI_CHAT: "0",
      RUNPHANTOM_ALLOWED_ORIGINS: "http://outside.invalid", RUNPHANTOM_ALLOWED_HOSTS: "outside.invalid",
      OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "",
    }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", chunk => { output += String(chunk); });
  child.stderr.on("data", chunk => { output += String(chunk); });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 25_000);
  try {
    const [code] = await once(child, "close");
    expect(code, output).toBe(0);
    expect(output).toContain(process.platform === "win32" ? "unsupported, no dispatch" : "admission, attribution, recovery and clear passed");
  } finally {
    clearTimeout(deadline);
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
