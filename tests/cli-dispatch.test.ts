import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const CLI_PROCESS_TIMEOUT_MS = 10_000;
// The test runner must leave the child its full deadline plus time to reap and clean up.
const CLI_TEST_TIMEOUT_MS = CLI_PROCESS_TIMEOUT_MS + 5_000;

function run(args: string[], env: Record<string, string> = {}) {
  const profile = mkdtempSync(path.join(tmpdir(), "runphantom-cli-"));
  try {
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !key.startsWith("RUNPHANTOM_") && key !== "OPENAI_API_KEY" && key !== "ANTHROPIC_API_KEY"));
    return spawnSync(process.execPath, ["src/index.ts", ...args], {
      cwd: root,
      env: {
        ...inherited,
        HOME: profile,
        USERPROFILE: profile,
        RUNPHANTOM_DB_PATH: path.join(profile, "local.db"),
        RUNPHANTOM_SECRET_STORE_PATH: path.join(profile, "secrets.json"),
        ...env,
      },
      encoding: "utf8",
      timeout: CLI_PROCESS_TIMEOUT_MS,
    });
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

describe("CLI dispatch compatibility", () => {
  test.each(["--help", "-h", "help"])("%s preserves the existing command surface", flag => {
    const result = run([flag]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("runphantom replay register");
    expect(result.stdout).toContain("runphantom mcp");
    expect(result.stdout).toContain("runphantom connect");
    expect(result.stderr).toBe("");
  }, CLI_TEST_TIMEOUT_MS);

  test.each(["--version", "-v", "version"])("%s retains the source version", flag => {
    const result = run([flag]);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("0.0.0-dev");
    expect(result.stderr).toBe("");
  }, CLI_TEST_TIMEOUT_MS);

  test("unknown commands keep usage exit status 64", () => {
    const result = run(["not-a-command"]);
    expect(result.status).toBe(64);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("unknown subcommand: not-a-command");
  }, CLI_TEST_TIMEOUT_MS);

  test("replay help retains nested argument dispatch", () => {
    const result = run(["replay", "--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("runphantom replay register [--cwd=DIR]");
    expect(result.stderr).toBe("");
  }, CLI_TEST_TIMEOUT_MS);
  test.each(["open", "start", "stop", "status", "serve", "mcp"])("%s --help prints usage instead of acting", verb => {
    const result = run([verb, "--help"]);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`runphantom ${verb} — `);
    expect(result.stdout).toContain("USAGE");
    expect(result.stderr).toBe("");
  }, CLI_TEST_TIMEOUT_MS);

  test("hooks --help lists every hook vendor and exits 0", () => {
    const result = run(["hooks", "--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("claude|cursor");
    expect(result.stdout).toContain("codex --local");
  }, CLI_TEST_TIMEOUT_MS);

  test("team serve --help prints team usage instead of failing", () => {
    const result = run(["team", "serve", "--help"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("runphantom team serve");
    expect(result.stderr).toBe("");
  }, CLI_TEST_TIMEOUT_MS);

  // `status` only looks for a daemon; none of these values may reach the default port instead.
  test.each(["abc", "0", "28012x", "28012.5", "-1", "65536"])("RUNPHANTOM_PORT=%s is refused in one line", value => {
    const result = run(["status"], { RUNPHANTOM_PORT: value });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`RUNPHANTOM_PORT must be a whole number from 1 to 65535, but it is "${value}".\n`);
  }, CLI_TEST_TIMEOUT_MS);

  test.each(["28012", "nonsense"])("--help prints the real default port when RUNPHANTOM_PORT=%s", value => {
    const result = run(["--help"], { RUNPHANTOM_PORT: value });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Exact daemon port (default: 5947).");
  }, CLI_TEST_TIMEOUT_MS);
});
