import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

/** Takes a free port of the replay range, and answers /health after a while. */
const REPLAY_AGENT = `import { writeFileSync } from "node:fs";
const { AFTER, FOLDER } = JSON.parse(await Bun.file("agent.json").text());
writeFileSync("started.json", JSON.stringify({ pid: process.pid, traces: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT }));
await Bun.sleep(AFTER);
for (let port = 61044; port >= 61020; port--) try { Bun.serve({ hostname: "127.0.0.1", port, fetch: () => Response.json({ ok: true, eventName: FOLDER.name, port, cwd: FOLDER.cwd ?? process.cwd(), command: "bun agent.ts" }) }); break; } catch {}
`;
test("replay register waits for a slow agent, tells it this port, and ends an agent that it refuses", async () => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "runphantom-register-"))), started: number[] = [];
  const register = async (name: string, port: number, after: number, cwd?: string) => {
    const folder = path.join(home, name); mkdirSync(path.join(folder, ".runphantom"), { recursive: true });
    writeFileSync(path.join(folder, "agent.ts"), REPLAY_AGENT); writeFileSync(path.join(folder, "agent.json"), JSON.stringify({ AFTER: after, FOLDER: { name, cwd } }));
    writeFileSync(path.join(folder, ".runphantom", "agents.yaml"), `${name}:\n  cwd: ${JSON.stringify(folder)}\n  command: bun agent.ts\n`);
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(RUNPHANTOM|OTEL)_/.test(key)));
    const child = Bun.spawn([process.execPath, path.join(root, "src/index.ts"), "replay", "register", `--cwd=${folder}`], { env: { ...inherited, HOME: home, USERPROFILE: home, RUNPHANTOM_PORT: String(port) }, stdout: "pipe", stderr: "pipe" });
    const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    const agent = existsSync(path.join(folder, "started.json")) ? JSON.parse(readFileSync(path.join(folder, "started.json"), "utf8")) as { pid: number; traces: string } : null;
    if (agent) started.push(agent.pid);
    return { code, error, agent };
  };
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const [first, second] = [0, 0].map(() => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })), ports = [first.port!, second.port!];
  await Promise.all([first.stop(true), second.stop(true)]);
  try {
    const [slow, wrong] = await Promise.all([register(`slow-${process.pid}`, ports[0], 11_000), register(`wrong-${process.pid}`, ports[1], 0, "/somewhere/else")]);
    expect(slow.code, slow.error).toBe(0);
    expect(slow.agent!.traces).toContain(`:${ports[0]}/v1/traces`); expect(alive(slow.agent!.pid)).toBe(true);
    expect(wrong.code).toBe(1); expect(wrong.error).toContain(`/health: ${path.resolve("/somewhere/else")}`); expect(alive(wrong.agent!.pid)).toBe(false);
  } finally { for (const pid of started) if (alive(pid)) process.kill(pid); rmSync(home, { recursive: true, force: true }); }
}, 60_000);
