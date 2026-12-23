import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const entry = path.resolve(import.meta.dir, "../src/index.ts");
const TEST_TIMEOUT_MS = 60_000;
let profile: string;
let children: Bun.Subprocess[];

beforeEach(() => {
  profile = realpathSync(mkdtempSync(path.join(tmpdir(), "runphantom-start-")));
  children = [];
});
afterEach(async () => {
  for (const child of children) child.kill("SIGKILL");
  await Promise.all(children.map(child => child.exited));
  rmSync(profile, { recursive: true, force: true });
}, TEST_TIMEOUT_MS);

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const { port } = server.address() as net.AddressInfo;
  await new Promise(resolve => server.close(resolve));
  return port;
}

const database = (name = "runs.db") => path.join(profile, name);

function cli(args: string[], env: Record<string, string>) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("RUNPHANTOM_") && !key.endsWith("_API_KEY")));
  const home = path.join(profile, "home");
  mkdirSync(home, { recursive: true });
  const child = Bun.spawn([process.execPath, "--no-env-file", entry, ...args], {
    cwd: profile,
    env: {
      ...inherited, HOME: home, USERPROFILE: home, RUNPHANTOM_DB_PATH: database(),
      RUNPHANTOM_SECRET_STORE_PATH: path.join(profile, "secrets.json"), RUNPHANTOM_CLAUDE_CLI_CHAT: "0", ...env,
    } as Record<string, string>,
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  children.push(child);
  return child;
}

async function run(args: string[], env: Record<string, string>) {
  const child = cli(args, env);
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, status };
}

async function healthyPid(port: number): Promise<number | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) });
    return ((await response.json()) as { pid: number }).pid;
  } catch { return null; }
}

async function until<T>(check: () => T | Promise<T>, timeout = 30_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("condition was not reached");
    await Bun.sleep(25);
  }
}

test("a second daemon on the same database is refused in one plain sentence", async () => {
  const port = await freePort();
  cli(["serve"], { RUNPHANTOM_PORT: String(port) });
  await until(() => healthyPid(port));

  const second = await run(["serve"], { RUNPHANTOM_PORT: String(await freePort()) });
  expect(second.status).toBe(1);
  expect(second.stderr.trim().split("\n")).toEqual([
    `Another Run Phantom daemon is already using ${database()}; stop it with \`bun x runphantom-dev stop\`, or press Ctrl+C in its terminal, then try again. To run both, set RUNPHANTOM_DB_PATH to a different file.`,
  ]);
  expect(await healthyPid(port)).not.toBeNull();
}, TEST_TIMEOUT_MS);

test("a port that another program uses is refused in one plain sentence", async () => {
  const other = net.createServer();
  await new Promise<void>((resolve, reject) => { other.once("error", reject); other.listen(0, "127.0.0.1", resolve); });
  const { port } = other.address() as net.AddressInfo;
  try {
    const { status, stderr } = await run(["serve"], { RUNPHANTOM_PORT: String(port) });
    expect(status).toBe(1);
    expect(stderr.trim().split("\n")).toEqual([`Port ${port} is already in use. Stop the program that uses it, or set RUNPHANTOM_PORT to a free port, then try again.`]);
  } finally { await new Promise(resolve => other.close(resolve)); }
}, TEST_TIMEOUT_MS);
