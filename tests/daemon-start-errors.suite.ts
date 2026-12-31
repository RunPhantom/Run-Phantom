import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { acquireCodingHookOwner } from "../src/coding-hooks/owner";
import { holdDatabase, processAlive } from "../src/daemon-process";
import { withPort } from "../src/connect-helper";
import { PROGRAM, PROGRAM_IN_PROJECT } from "../src/source-paths";
import { childWaitMs } from "./helpers/state-wait";
import { freePort } from "./helpers/free-port";

const entry = path.resolve(import.meta.dir, "../src/index.ts");
const TEST_TIMEOUT_MS = childWaitMs(60_000);
let profile: string;
let children: Bun.Subprocess[];
let detached: number[];
/** Without it, `stop` would look at the default port, where the person's own daemon may answer. */
let idlePort: number;

beforeEach(async () => {
  idlePort = await freePort();
  profile = realpathSync(mkdtempSync(path.join(tmpdir(), "runphantom-start-")));
  children = [];
  detached = [];
});
afterEach(async () => {
  for (const child of children) child.kill("SIGKILL");
  await Promise.all(children.map(child => child.exited));
  for (const pid of detached) if (alive(pid)) process.kill(pid, "SIGKILL");
  await until(() => !detached.some(alive));
  // A start that finds another daemon ends its own, which this file does not know. Windows keeps the log of such a process in use for a moment.
  await until(() => {
    try { rmSync(profile, { recursive: true, force: true }); return true; }
    catch (error) { if ((error as { code?: string }).code !== "EBUSY") throw error; return false; }
  });
}, TEST_TIMEOUT_MS);

const alive = processAlive;
const state = (file: "pid" | "port") => path.join(profile, "home", ".runphantom", `runphantom.${file}`);
const log = () => path.join(profile, "home", ".runphantom", "runphantom.log");
const recorded = () => [state("pid"), state("port")].map(file => existsSync(file) ? readFileSync(file, "utf8") : null);
const database = (name = "runs.db") => path.join(profile, name);

function cli(args: string[], env: Record<string, string>, stdin: Blob | "ignore" = "ignore") {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("RUNPHANTOM_") && !key.endsWith("_API_KEY")));
  const home = path.join(profile, "home");
  const bin = path.join(profile, "bin");
  mkdirSync(home, { recursive: true });
  // `stop` also stops the login service, which belongs to the real user whatever HOME says.
  mkdirSync(bin, { recursive: true });
  for (const name of ["launchctl", "systemctl"]) if (!existsSync(path.join(bin, name))) writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const child = Bun.spawn([process.execPath, "--no-env-file", entry, ...args], {
    cwd: profile,
    env: {
      ...inherited, ...(process.platform === "win32" ? {} : { PATH: `${bin}:${inherited.PATH ?? ""}` }), HOME: home, USERPROFILE: home, RUNPHANTOM_DB_PATH: database(),
      RUNPHANTOM_SECRET_STORE_PATH: path.join(profile, "secrets.json"), RUNPHANTOM_CLAUDE_CLI_CHAT: "0", RUNPHANTOM_PORT: String(idlePort), ...env,
    } as Record<string, string>,
    stdin, stdout: "pipe", stderr: "pipe",
  });
  children.push(child);
  return child;
}

/** A daemon signs its record just after it starts to listen. */
const signed = (pid: number) => until(() => existsSync(path.join(path.dirname(state("pid")), "daemons", `${pid}.json`)));

/** Makes `systemctl --user stop` end this daemon, as the login service does. */
function loginService(pid: number): void {
  writeFileSync(path.join(profile, "bin", "systemctl"), `#!/bin/sh\n[ "$2" = stop ] || exit 0\nkill ${pid}\nwhile kill -0 ${pid} 2>/dev/null; do sleep 0.05; done\n`, { mode: 0o755 });
}

async function run(args: string[], env: Record<string, string>, stdin: Blob | "ignore" = "ignore") {
  const child = cli(args, env, stdin);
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

test("the hints of the terminal name a command that starts from every folder", async () => {
  const status = await run(["status"], {}), help = await run(["runs", "--help"], {});
  expect([status.status, status.stdout]).toEqual([1, `not running\nhint: start it with \`${withPort(idlePort, `${PROGRAM} start`, process.platform === "win32")}\`, then open http://localhost:${idlePort}\n`]);
  expect(help.stdout).toContain(`\n    ${PROGRAM} runs show RUN`);
  expect((await run(["no-such-command"], {})).stderr).toContain(`run \`${PROGRAM} --help\` for usage.`);
}, TEST_TIMEOUT_MS);

test("a second daemon on the same database is refused in one plain sentence", async () => {
  const port = await freePort();
  cli(["serve"], { RUNPHANTOM_PORT: String(port) });
  await until(() => healthyPid(port));

  const second = await run(["serve"], { RUNPHANTOM_PORT: String(await freePort()) });
  expect(second.status).toBe(1);
  expect(second.stderr.trim().split("\n")).toEqual([
    `Another Run Phantom daemon is already using ${database()}; stop it with \`${PROGRAM} stop\`, or press Ctrl+C in its terminal, then try again. To run both, set RUNPHANTOM_DB_PATH to a different file.`,
  ]);
  expect(await healthyPid(port)).not.toBeNull();
}, TEST_TIMEOUT_MS);

/** The setup text for coding agents names the folder, because their shell may stand in a project that has its own `src/index.ts`. */
test("the printed commands start Run Phantom from a project with the same file name, without a key from the shell", async () => {
  const project = path.join(profile, "their project"), port = await freePort();
  mkdirSync(path.join(project, "src"), { recursive: true });
  writeFileSync(path.join(project, "src/index.ts"), 'console.log("THEIR PROGRAM RAN");');
  writeFileSync(path.join(project, ".env"), "ANTHROPIC_API_KEY=of-the-project\n");
  const inProject = async (args: string[]) => {
    const child = Bun.spawn([process.execPath, `--cwd=${path.resolve(import.meta.dir, "..")}`, "src/index.ts", ...args], { cwd: project, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, HOME: profile, USERPROFILE: profile, RUNPHANTOM_DB_PATH: "", RUNPHANTOM_PORT: String(port), OPENAI_API_KEY: "of-the-shell", HTTP_PROXY: "http://127.0.0.1:9", http_proxy: "http://127.0.0.1:9", NO_PROXY: "", no_proxy: "" } });
    const [status, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { status, out: out + error };
  };
  const started = await inProject(["start", "--without-keys"]);
  expect(started.out).not.toContain("THEIR PROGRAM RAN");
  expect([started.status, started.out.includes(`Stop: ${PROGRAM} stop`)]).toEqual([0, true]);
  detached.push((await healthyPid(port))!);
  const { keys } = await (await fetch(`http://127.0.0.1:${port}/api/secrets`)).json() as { keys: Record<string, { configured: boolean }> };
  expect(Object.keys(keys).length).toBeGreaterThan(1);
  expect(Object.entries(keys).filter(([, key]) => key.configured)).toEqual([]);
  expect((await inProject(["start", "--without-keys"])).out).toContain("--without-keys changed nothing");
  expect((await inProject(["start"])).out).not.toContain("--without-keys");
  expect((await (await fetch(`http://127.0.0.1:${port}/health`)).json() as { folder?: string }).folder).toBe(path.resolve(import.meta.dir, ".."));
  expect((await inProject(["runs"])).out).toContain(`Connect an agent with \`${withPort(port, PROGRAM_IN_PROJECT, process.platform === "win32")} connect\``);
  expect((await (await fetch(`http://127.0.0.1:${port}/health`)).json() as { ownDatabase?: boolean }).ownDatabase).toBe(false);
  const guide = await inProject(["connect", "--print=guide"]);
  expect(guide.status).toBe(0);
  expect(PROGRAM).toBe(`bun --cwd="${path.resolve(import.meta.dir, "..")}" src/index.ts`);
  expect(guide.out).toContain(`\`RUNPHANTOM_PORT=${port} ${PROGRAM} runs review <id>\``);
  expect(guide.out).not.toContain("`runphantom ");
  expect((await inProject(["start", "--without-key"])).out).toContain("unknown flag: --without-key");
}, TEST_TIMEOUT_MS);

test("a start with another database is refused instead of using the one that is already open", async () => {
  const port = await freePort(), env = { RUNPHANTOM_PORT: String(port) };
  expect((await run(["start"], env)).status).toBe(0);
  const pid = (await healthyPid(port))!;
  detached.push(pid);
  const second = await run(["start"], { ...env, RUNPHANTOM_DB_PATH: database("other.db") });
  expect([second.status, second.stdout]).toEqual([1, ""]);
  expect(second.stderr.trim()).toBe(`Run Phantom is already running on :${port}, but it does not use ${database("other.db")}. Stop it with \`${PROGRAM} stop\` first. To run both, set RUNPHANTOM_PORT to a free port as well.`);
  expect([existsSync(database("other.db")), recorded()]).toEqual([false, [String(pid), String(port)]]);
  expect((await run(["start"], env)).status).toBe(0);
}, TEST_TIMEOUT_MS);

test("reset changes nothing unless someone says yes, and an input that ends is not a yes", async () => {
  const env = { RUNPHANTOM_PORT: String(await freePort()) };
  expect((await run(["start"], env)).status).toBe(0);
  const pid = (await healthyPid(Number(env.RUNPHANTOM_PORT)))!;
  detached.push(pid);
  for (const [stdin, words] of [[new Blob(["n\n"]), "reset cancelled\n"], ["ignore", "nobody answered. Nothing was deleted."]] as const) {
    const result = await run(["reset"], env, stdin);
    expect([result.status, result.stdout]).toEqual([1, ""]);
    expect(result.stderr).toContain(words);
    expect([alive(pid), existsSync(database())]).toEqual([true, true]);
  }
  const uninstall = await run(["uninstall"], env);
  expect(uninstall.status).toBe(1);
  expect(uninstall.stderr).toContain("nobody answered. Nothing was removed.");
  expect(alive(pid)).toBe(true);
}, TEST_TIMEOUT_MS);

test("a daemon is refused before it opens or upgrades a database that is in use", async () => {
  // What is held here can be another daemon in the middle of an upgrade, or an uninstall that deletes the files.
  writeFileSync(database(), "");
  const held = holdDatabase(database())!;
  const second = await run(["serve"], { RUNPHANTOM_PORT: String(await freePort()) });
  expect(second.status).toBe(1);
  expect(second.stderr).toStartWith("Another Run Phantom daemon is already using");
  expect(readFileSync(database()).length).toBe(0);
  expect(existsSync(`${database()}-wal`)).toBe(false);

  held.release();
  const port = await freePort();
  cli(["serve"], { RUNPHANTOM_PORT: String(port) });
  await until(() => healthyPid(port));
  expect(readFileSync(database()).length).toBeGreaterThan(0);
}, TEST_TIMEOUT_MS);

test("the files of a database are only free to delete once no daemon holds it", async () => {
  expect(holdDatabase(path.join(profile, "absent", "runs.db"))).not.toBeNull();
  writeFileSync(database(), "");
  const daemon = await acquireCodingHookOwner(database());
  expect(holdDatabase(database())).toBeNull();
  await daemon.release();
  const held = holdDatabase(database())!;
  expect(await acquireCodingHookOwner(database()).catch((error: Error) => error.message)).toStartWith("occupied");
  held.release();
  await (await acquireCodingHookOwner(database())).release();
});

test("two starts at once both succeed while the database takes long to update", async () => {
  const holder = Bun.spawn([process.execPath, "-e", `const { Database } = require("bun:sqlite"); const db = new Database(${JSON.stringify(database())}); db.exec("PRAGMA journal_mode=WAL"); db.exec("BEGIN IMMEDIATE"); console.log(1); setTimeout(() => process.exit(), 7000)`], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  children.push(holder); await holder.stdout.getReader().read();
  const port = await freePort(), env = { RUNPHANTOM_PORT: String(port) };
  // The first one is recorded as soon as its daemon runs. Before that both would try out the port at the same moment.
  const first = run(["start"], env); await until(() => existsSync(state("pid")));
  const starts = await Promise.all([first, run(["start"], env)]);
  const pid = await healthyPid(port); if (pid) detached.push(pid);
  expect(starts.map(start => [start.status, start.stderr])).toEqual([[0, ""], [0, ""]]);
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

test("a failed start is reported at once and leaves the healthy daemon stoppable", async () => {
  const port = await freePort();
  expect((await run(["start"], { RUNPHANTOM_PORT: String(port) })).status).toBe(0);
  const pid = (await healthyPid(port))!;
  detached.push(pid);
  expect(recorded()).toEqual([String(pid), String(port)]);

  const started = Date.now();
  const second = await run(["start"], { RUNPHANTOM_PORT: String(await freePort()) });
  expect(second.status).toBe(1);
  expect(Date.now() - started).toBeLessThan(20_000);
  expect(second.stderr.trim().split("\n")).toHaveLength(1);
  expect(second.stderr).toContain(`Another Run Phantom daemon is already using ${database()}`);
  expect(recorded()).toEqual([String(pid), String(port)]);

  const stopped = await run(["stop"], {});
  expect(stopped.stdout).toContain(`Run Phantom stopped (pid ${pid})`);
  expect(alive(pid)).toBe(false);
}, TEST_TIMEOUT_MS);

test("a failed start keeps the port file that locates a foreground daemon", async () => {
  const port = await freePort();
  const foreground = cli(["serve"], { RUNPHANTOM_PORT: String(port) });
  await until(() => healthyPid(port)); await signed(foreground.pid);
  expect((await run(["start"], { RUNPHANTOM_PORT: String(port) })).status).toBe(0);
  expect(recorded()).toEqual([null, String(port)]);

  expect((await run(["start"], { RUNPHANTOM_PORT: String(await freePort()) })).status).toBe(1);
  expect(recorded()).toEqual([null, String(port)]);
  expect((await run(["stop"], {})).stdout).toContain(`Run Phantom stopped (pid ${foreground.pid})`);
}, TEST_TIMEOUT_MS);

test("a failed first start gives its exit code and leaves no state files", async () => {
  writeFileSync(database(), "not a database ".repeat(100));
  const failed = await run(["start"], { RUNPHANTOM_PORT: String(await freePort()) });
  expect(failed.status).toBe(1);
  expect(failed.stderr.trim()).toBe(`Run Phantom exited with code 1 before it was ready. Log: ${log()}`);
  expect(recorded()).toEqual([null, null]);
}, TEST_TIMEOUT_MS);

test("an unusable database folder is named", async () => {
  writeFileSync(path.join(profile, "file"), "");
  const env = { RUNPHANTOM_PORT: String(await freePort()), RUNPHANTOM_DB_PATH: path.join(profile, "file", "runs.db") };
  const sentence = `The database folder ${path.join(profile, "file")} cannot be opened or created; check the path and its permissions, or set RUNPHANTOM_DB_PATH.`;
  expect(await run(["serve"], env)).toEqual({ stdout: "", stderr: `${sentence}\n`, status: 1 });
  expect(await run(["start"], env)).toEqual({ stdout: "", stderr: `${sentence} Log: ${log()}\n`, status: 1 });
}, TEST_TIMEOUT_MS);

test("a failed start never quotes lines that another daemon adds to the shared log", async () => {
  writeFileSync(path.join(profile, "fail.ts"), 'if (process.argv.includes("serve")) { await Bun.sleep(300); process.exit(1); }');
  writeFileSync(path.join(profile, "bunfig.toml"), 'preload = ["./fail.ts"]\n');
  mkdirSync(path.dirname(log()), { recursive: true, mode: 0o700 });
  const other = setInterval(() => appendFileSync(log(), "DrizzleQueryError: Failed query: insert into spans params: CAPTURED-TEXT\n"), 20);
  try {
    const failed = await run(["start"], { RUNPHANTOM_PORT: String(await freePort()) });
    expect(failed.status).toBe(1);
    expect(failed.stderr.trim()).toBe(`Run Phantom exited with code 1 before it was ready. Log: ${log()}`);
  } finally { clearInterval(other); }
}, TEST_TIMEOUT_MS);

/** A process of this test's own whose pid the state files still name, as after a crash and pid reuse. */
async function recordUnrelated(args: string[] = []): Promise<Bun.Subprocess> {
  const unrelated = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)", ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  children.push(unrelated);
  mkdirSync(path.dirname(state("pid")), { recursive: true, mode: 0o700 });
  writeFileSync(state("pid"), String(unrelated.pid));
  writeFileSync(state("port"), String(await freePort()));
  return unrelated;
}

test("a failed start drops a record whose pid now belongs to another program", async () => {
  const unrelated = await recordUnrelated();
  writeFileSync(database(), "not a database ".repeat(100));
  expect((await run(["start"], { RUNPHANTOM_PORT: String(await freePort()) })).status).toBe(1);
  expect(recorded()).toEqual([null, null]);
  expect((await run(["stop"], { RUNPHANTOM_PORT: String(await freePort()) })).stdout).toContain("not running");
  expect(alive(unrelated.pid)).toBe(true);
}, TEST_TIMEOUT_MS);

test("stop does not signal a recorded pid it cannot confirm", async () => {
  // It looks like a daemon, but it started after the record was written.
  const unrelated = await recordUnrelated(["serve"]), past = new Date(Date.now() - 60_000);
  utimesSync(state("pid"), past, past);
  const stopped = await run(["stop"], {});
  expect(alive(unrelated.pid)).toBe(true);
  expect(stopped.status).toBe(1);
  expect(stopped.stderr).toContain(`pid ${unrelated.pid} could not be confirmed as this profile's daemon`);
  expect(recorded()[0]).toBe(String(unrelated.pid));
}, TEST_TIMEOUT_MS);

test("a failed start keeps a record that it cannot confirm", async () => {
  const unrelated = await recordUnrelated(["serve"]), past = new Date(Date.now() - 60_000), before = recorded();
  utimesSync(state("pid"), past, past);
  writeFileSync(database(), "not a database ".repeat(100));
  expect((await run(["start"], { RUNPHANTOM_PORT: String(await freePort()) })).status).toBe(1);
  expect(recorded()).toEqual(before); expect(alive(unrelated.pid)).toBe(true);
}, TEST_TIMEOUT_MS);

test.skipIf(process.platform !== "linux")("a daemon that has ended counts as ended while its parent has not collected it", async () => {
  // The shell becomes a program that never waits for the child it started. Until then it could collect the child itself.
  const parent = Bun.spawn(["sh", "-c", "sleep 61 & echo $!; exec sleep 60"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  children.push(parent);
  const { value } = await parent.stdout.getReader().read(), pid = Number(new TextDecoder().decode(value));
  await until(() => readFileSync(`/proc/${parent.pid}/cmdline`, "utf8").startsWith("sleep"));
  process.kill(pid, "SIGKILL");
  await until(() => / Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")));
  expect(() => process.kill(pid, 0)).not.toThrow(); expect(alive(pid)).toBe(false);
}, TEST_TIMEOUT_MS);

for (const [name, args, sign] of [["does not run the daemon command", [], false], ["is not the process that signed the record", ["serve"], true]] as const) test(`stop drops a record whose process ${name}`, async () => {
  const unrelated = await recordUnrelated([...args]);
  if (sign) {
    mkdirSync(path.join(path.dirname(state("pid")), "daemons"), { mode: 0o700 });
    writeFileSync(path.join(path.dirname(state("pid")), "daemons", `${unrelated.pid}.json`), JSON.stringify({ identity: "an earlier process", port: 1 }));
  }
  const stopped = await run(["stop"], { RUNPHANTOM_PORT: String(await freePort()) });
  expect(alive(unrelated.pid)).toBe(true);
  expect(stopped).toMatchObject({ status: 0, stderr: "" }); expect(stopped.stdout).toContain(`not running (stale pid ${unrelated.pid})`);
  expect(recorded()).toEqual([null, null]);
}, TEST_TIMEOUT_MS);

test("a healthy daemon stays stoppable after the clock was set, which moves its start time past the record", async () => {
  expect((await run(["start"], { RUNPHANTOM_PORT: String(await freePort()) })).status).toBe(0);
  const pid = Number(recorded()[0]), past = new Date(Date.now() - 3_600_000);
  detached.push(pid); await signed(pid);
  for (const file of ["pid", "port"] as const) utimesSync(state(file), past, past);
  expect((await run(["stop"], {})).stdout).toContain(`Run Phantom stopped (pid ${pid})`);
}, TEST_TIMEOUT_MS);

test("stop reaches a foreground daemon that was started with another argument", async () => {
  const port = await freePort(), daemon = cli(["serve", "--verbose"], { RUNPHANTOM_PORT: String(port) });
  await until(() => healthyPid(port)); await signed(daemon.pid);
  expect((await run(["start"], { RUNPHANTOM_PORT: String(port) })).status).toBe(0);
  expect((await run(["stop"], {})).stdout).toContain(`Run Phantom stopped (pid ${daemon.pid})`);
}, TEST_TIMEOUT_MS);

test("uninstall leaves the daemon of another profile alone when this profile only adopted its port", async () => {
  const other = path.join(profile, "other"), port = await freePort();
  mkdirSync(other);
  const daemon = cli(["serve"], { RUNPHANTOM_PORT: String(port), HOME: other, USERPROFILE: other, RUNPHANTOM_DB_PATH: database("other.db") });
  await until(() => healthyPid(port));
  expect((await run(["start"], { RUNPHANTOM_PORT: String(port), RUNPHANTOM_DB_PATH: database("other.db") })).status).toBe(0);
  const removed = await run(["uninstall", "--yes"], {});
  expect(removed).toMatchObject({ status: 0 }); expect(removed.stdout).not.toContain("stopped Run Phantom daemon");
  expect(alive(daemon.pid)).toBe(true); expect(recorded()).toEqual([null, null]);
}, TEST_TIMEOUT_MS);

test("reset and uninstall keep a database that a daemon uses on a port nobody recorded", async () => {
  const file = path.join(profile, "home", ".runphantom", "runphantom.db"), port = await freePort();
  const daemon = cli(["serve"], { RUNPHANTOM_PORT: String(port), RUNPHANTOM_DB_PATH: file });
  await until(() => healthyPid(port));
  const reset = cli(["reset"], { RUNPHANTOM_PORT: String(await freePort()), RUNPHANTOM_DB_PATH: file }, new Blob(["y\n"]));
  expect(await new Response(reset.stderr).text()).toContain("aborting reset"); expect(await reset.exited).toBe(1);
  const removed = await run(["uninstall", "--wipe", "--yes"], { RUNPHANTOM_DB_PATH: file });
  expect(removed.status).toBe(1); expect(`${removed.stdout}${removed.stderr}`).toContain(`still using ${file}`);
  expect(alive(daemon.pid)).toBe(true); expect(existsSync(file)).toBe(true);
}, TEST_TIMEOUT_MS);

/** The pid of a process that has already exited, as a crashed daemon leaves behind. */
async function recordDead(port: number): Promise<void> {
  const dead = Bun.spawn([process.execPath, "-e", ""], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await dead.exited;
  mkdirSync(path.dirname(state("pid")), { recursive: true, mode: 0o700 });
  writeFileSync(state("pid"), String(dead.pid));
  writeFileSync(state("port"), String(port));
}

test("stop reports a dead record without stopping another profile's daemon on its port", async () => {
  const other = path.join(profile, "other"), port = await freePort();
  mkdirSync(other);
  const daemon = cli(["serve"], { RUNPHANTOM_PORT: String(port), HOME: other, USERPROFILE: other, RUNPHANTOM_DB_PATH: database("other.db") });
  await until(() => healthyPid(port));
  await recordDead(port);

  const stopped = await run(["stop"], {});
  expect(alive(daemon.pid)).toBe(true);
  expect(stopped.status).toBe(1);
  expect(stopped.stdout).not.toContain("not running");
  expect(stopped.stderr).toContain(`something answers on :${port}, but it could not be confirmed as this profile's daemon`);
  // A second `stop` must not mistake the other daemon for this profile's foreground one.
  expect(recorded()[1]).toBe(String(port));
  await run(["stop"], {});
  expect(alive(daemon.pid)).toBe(true);
}, TEST_TIMEOUT_MS);

test("stop never signals an unrelated program whose pid the answering service reports", async () => {
  // A container that publishes the port reports a pid from its own namespace, where another daemon may run.
  const unrelated = await recordUnrelated(["serve"]);
  const service = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ service: "runphantom", pid: unrelated.pid }) });
  try {
    const files = { dead: () => recordDead(service.port!), none: () => rmSync(state("pid")) };
    for (const record of ["dead", "none"] as const) {
      await files[record]();
      const stopped = await run(["stop"], {});
      expect(alive(unrelated.pid)).toBe(true);
      expect(stopped.status).toBe(1);
      expect(stopped.stderr).toContain("could not be confirmed as this profile's daemon");
      expect(recorded()[1]).toBe(String(service.port));
    }
  } finally { await service.stop(true); }
}, TEST_TIMEOUT_MS);

test("stop reaches a daemon that is still starting", async () => {
  writeFileSync(path.join(profile, "slow.ts"), 'if (process.argv.includes("serve")) Bun.sleepSync(60_000);');
  writeFileSync(path.join(profile, "bunfig.toml"), 'preload = ["./slow.ts"]\n');
  const starting = cli(["start"], { RUNPHANTOM_PORT: String(await freePort()) });
  const pid = Number(await until(() => recorded()[0]));
  detached.push(pid);
  expect((await run(["stop"], {})).stdout).toContain(`Run Phantom stopped (pid ${pid})`);
  expect(alive(pid)).toBe(false);
  expect(await starting.exited).toBe(1);
  expect(recorded()).toEqual([null, null]);
}, TEST_TIMEOUT_MS);

test("a start that loses a race adopts the port that answers but not the pid it reports", async () => {
  const exited = path.join(profile, "exited"), unrelated = await recordUnrelated(), port = await freePort();
  writeFileSync(path.join(profile, "lose.ts"), `if (process.argv.includes("serve")) { await Bun.write(${JSON.stringify(exited)}, "1"); process.exit(1); }`);
  writeFileSync(path.join(profile, "bunfig.toml"), 'preload = ["./lose.ts"]\n');
  const starting = cli(["start"], { RUNPHANTOM_PORT: String(port) });
  await until(() => existsSync(exited));
  const winner = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => Response.json({ service: "runphantom", pid: unrelated.pid }) });
  try {
    expect(await starting.exited).toBe(0);
    expect(recorded()).toEqual([null, String(port)]);
    await run(["stop"], {});
    expect(alive(unrelated.pid)).toBe(true);
  } finally { await winner.stop(true); }
}, TEST_TIMEOUT_MS);

test("a daemon too busy to answer keeps its record, and uninstall keeps its database", async () => {
  const block = path.join(profile, "block"), home = path.join(profile, "home");
  writeFileSync(path.join(profile, "busy.ts"), `import { existsSync, rmSync } from "node:fs";
    if (process.argv.includes("serve")) setInterval(() => {
      if (existsSync(${JSON.stringify(block)})) { rmSync(${JSON.stringify(block)}); Bun.sleepSync(60_000); }
    }, 20);`);
  writeFileSync(path.join(profile, "bunfig.toml"), 'preload = ["./busy.ts"]\n');
  const file = path.join(home, ".runphantom", "runphantom.db"), port = await freePort();
  const env = async () => ({ RUNPHANTOM_DB_PATH: file, RUNPHANTOM_PORT: String(await freePort()) });
  expect((await run(["start"], { ...await env(), RUNPHANTOM_PORT: String(port) })).status).toBe(0);
  const pid = (await healthyPid(port))!;
  detached.push(pid);
  writeFileSync(block, "");
  await until(() => !existsSync(block));

  expect((await run(["start"], await env())).status).toBe(1);
  expect(recorded()).toEqual([String(pid), String(port)]);
  expect((await run(["status"], await env())).stdout).toContain(`pid ${pid} alive`);
  // Every command that deletes the database has to notice the busy daemon first.
  if (process.platform !== "win32") {
    expect((await run(["reset"], { ...await env() }, new Blob(["y\n"]))).stderr).toContain("aborting reset");
    expect(existsSync(file)).toBe(true);
  }
  const removed = await run(["uninstall", "--wipe", "--yes"], { RUNPHANTOM_DB_PATH: file });
  // Windows ends the process at once, so only there may its database go.
  expect(alive(pid)).toBe(process.platform !== "win32");
  expect(existsSync(file), `${removed.stdout}${removed.stderr}`).toBe(alive(pid));
  expect(removed.status).toBe(alive(pid) ? 1 : 0);
}, TEST_TIMEOUT_MS);

test("a busy foreground daemon that left only a port file is not called stopped", async () => {
  // It accepts connections and never answers, like a daemon in the middle of long work.
  const busy = net.createServer(socket => socket.on("error", () => {})), sockets = new Set<net.Socket>();
  busy.on("connection", socket => sockets.add(socket));
  await new Promise<void>(resolve => busy.listen(0, "127.0.0.1", resolve));
  const { port } = busy.address() as net.AddressInfo;
  try {
    mkdirSync(path.dirname(state("port")), { recursive: true, mode: 0o700 });
    writeFileSync(state("port"), String(port));
    writeFileSync(database(), "not a database ".repeat(100));
    expect((await run(["start"], { RUNPHANTOM_PORT: String(await freePort()) })).status).toBe(1);
    const stopped = await run(["stop"], {});
    expect(stopped.stderr).toContain("could not be confirmed");
    expect(stopped.stdout).not.toContain("not running");
    expect(recorded()).toEqual([null, String(port)]);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => busy.close(resolve));
  }
}, TEST_TIMEOUT_MS);

test("stop and reset reach a foreground daemon that started after its port file, or left none", async () => {
  for (const [command, port, file] of [["stop", await freePort(), true], ["stop", await freePort(), false], ["reset", await freePort(), false]] as const) {
    const daemon = cli(["serve"], { RUNPHANTOM_PORT: String(port) });
    await until(() => healthyPid(port)); await signed(daemon.pid);
    if (file) {
      mkdirSync(path.dirname(state("port")), { recursive: true, mode: 0o700 });
      writeFileSync(state("port"), String(port));
      utimesSync(state("port"), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    }
    const result = await run([command], { RUNPHANTOM_PORT: String(port) }, new Blob(["y\n"]));
    expect(result.stdout).toContain(`Run Phantom stopped (pid ${daemon.pid})`);
    expect(result.stderr).not.toContain("aborting");
    expect(alive(daemon.pid)).toBe(false);
  }
}, TEST_TIMEOUT_MS);

test("stop finds the foreground daemon that status finds, also when no file names its port", async () => {
  const env = { RUNPHANTOM_PORT: String(await freePort()) }, daemon = cli(["serve"], env);
  await until(() => healthyPid(Number(env.RUNPHANTOM_PORT))); await signed(daemon.pid);
  expect(recorded()).toEqual([null, null]);
  expect((await run(["status"], env)).stdout).toContain("no pid file");
  expect((await run(["stop"], env)).stdout).toBe(`Run Phantom stopped (pid ${daemon.pid})\n`);
  expect(alive(daemon.pid)).toBe(false);
}, TEST_TIMEOUT_MS);

test("stop leaves the daemon of another profile alone, and does not say that nothing is running", async () => {
  const other = path.join(profile, "other"), env = { RUNPHANTOM_PORT: String(await freePort()) };
  mkdirSync(other);
  const daemon = cli(["serve"], { ...env, HOME: other, USERPROFILE: other, RUNPHANTOM_DB_PATH: database("other.db") });
  await until(() => healthyPid(Number(env.RUNPHANTOM_PORT)));
  expect(await run(["stop"], env)).toEqual({ status: 1, stdout: "", stderr: `Run Phantom was not stopped: something answers on :${env.RUNPHANTOM_PORT}, but it could not be confirmed as this profile's daemon. If it is Run Phantom, it was started in the foreground: press Ctrl+C in its terminal.\n` });
  expect(alive(daemon.pid)).toBe(true);
}, TEST_TIMEOUT_MS);

test("start clears a dead pid when it finds a running daemon, so stop can reach it", async () => {
  const port = await freePort(), daemon = cli(["serve"], { RUNPHANTOM_PORT: String(port) });
  await until(() => healthyPid(port)); await signed(daemon.pid);
  await recordDead(port);
  expect((await run(["start"], { RUNPHANTOM_PORT: String(port) })).status).toBe(0);
  expect(recorded()).toEqual([null, String(port)]);
  expect((await run(["stop"], {})).stdout).toContain(`Run Phantom stopped (pid ${daemon.pid})`);
}, TEST_TIMEOUT_MS);

test("reset leaves an unrelated program with a reused pid alone and still resets", async () => {
  const unrelated = await recordUnrelated();
  writeFileSync(database(), "");
  const reset = cli(["reset"], { RUNPHANTOM_PORT: String(await freePort()) }, new Blob(["y\n"]));
  expect(await reset.exited).toBe(0);
  expect(existsSync(database())).toBe(false);
  expect(alive(unrelated.pid)).toBe(true);
}, TEST_TIMEOUT_MS);

test("stop ignores another kind of service on the recorded port", async () => {
  const service = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("hello") });
  try {
    await recordDead(service.port!);
    const stopped = await run(["stop"], { RUNPHANTOM_PORT: String(await freePort()) });
    expect(stopped).toMatchObject({ status: 0, stderr: "" });
    expect(recorded()).toEqual([null, null]);
  } finally { await service.stop(true); }
}, TEST_TIMEOUT_MS);

test.skipIf(process.platform !== "linux")("stop looks again after stopping a login service beside a dead pid", async () => {
  const port = await freePort(), daemon = cli(["serve"], { RUNPHANTOM_PORT: String(port) });
  await until(() => healthyPid(port)); await signed(daemon.pid);
  await recordDead(port);
  loginService(daemon.pid);
  const stopped = await run(["stop"], {});
  expect(stopped).toEqual({ status: 0, stdout: `Run Phantom startup service stopped.\nRun Phantom stopped (pid ${daemon.pid})\n`, stderr: "" });
  expect(recorded()).toEqual([null, null]);
}, TEST_TIMEOUT_MS);
