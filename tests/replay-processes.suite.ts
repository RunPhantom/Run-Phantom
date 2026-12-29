import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { answersWithout, listStartedAgents, rememberStartedAgent, startedAgentsDir, stopStartedAgents } from "../src/replay-processes";
import { runUninstall } from "../src/uninstall";

let home: string, state: string;
const pids: number[] = [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** Without waiting: a stop that is reported has to be over. An ended child may still be listed as a zombie until this process has collected it. */
function expectEnded(pid: number): void {
  if (process.platform === "win32") { expect(alive(pid)).toBe(false); return; }
  expect(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim()).toMatch(/^(Z.*)?$/);
}
/** Leads a group of its own, as a replay agent does, and starts a child of its own when asked. */
async function agent(withChild = false, stubborn = false): Promise<{ pid: number; child: number }> {
  const idle = `${stubborn ? 'process.on("SIGTERM", () => {}); ' : ""}setInterval(() => {}, 1000);`;
  const code = withChild ? `const child = require("node:child_process").spawn(process.execPath, ["-e", "${idle}"], { stdio: "ignore" }); console.log(child.pid); ${idle}` : `${idle} console.log(0);`;
  const started = spawn(process.execPath, ["-e", code], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const [line] = await new Promise<string[]>(resolve => started.stdout.once("data", (chunk: Buffer) => resolve(String(chunk).split("\n"))));
  pids.push(started.pid!, ...(Number(line) ? [Number(line)] : []));
  return { pid: started.pid!, child: Number(line) };
}
beforeEach(() => { home = realpathSync(mkdtempSync(path.join(tmpdir(), "rp-replay-agents-"))); state = path.join(home, ".runphantom"); });
afterEach(() => { for (const pid of pids.splice(0)) try { process.kill(pid, "SIGKILL"); } catch { /* It has ended. */ } rmSync(home, { recursive: true, force: true }); });

test("only the named agent is stopped, with everything it started", async () => {
  const [shop, other] = [await agent(true), await agent()];
  await rememberStartedAgent(state, "shop", shop.pid);
  await rememberStartedAgent(state, "other", other.pid);
  expect(await stopStartedAgents(state, "shop")).toEqual({ stopped: [{ eventName: "shop", pid: shop.pid }], running: [] });
  expectEnded(shop.pid);
  for (let tries = 0; alive(shop.child) && tries < 40; tries++) await Bun.sleep(50);
  expect(alive(shop.child)).toBe(false);
  expect(alive(other.pid)).toBe(true);
  expect(await listStartedAgents(state)).toEqual([{ eventName: "other", pid: other.pid }]);
});

test.skipIf(process.platform === "win32")("an agent that ignores the request to stop is ended before the stop is reported", async () => {
  const { pid } = await agent(false, true);
  await rememberStartedAgent(state, "shop", pid);
  expect(await stopStartedAgents(state)).toEqual({ stopped: [{ eventName: "shop", pid }], running: [] });
  expectEnded(pid);
}, 20_000);

test("a number that now belongs to another process is left alone and forgotten", async () => {
  const stranger = await agent();
  await rememberStartedAgent(state, "shop", stranger.pid);
  const file = path.join(startedAgentsDir(state), `${stranger.pid}.json`);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), identity: "an earlier process" }));
  writeFileSync(path.join(startedAgentsDir(state), "notes.txt"), "not a record");
  expect(await listStartedAgents(state)).toEqual([]);
  expect(await stopStartedAgents(state)).toEqual({ stopped: [], running: [] });
  expect(alive(stranger.pid)).toBe(true);
  expect(readdirSync(startedAgentsDir(state))).toEqual(["notes.txt"]);
});

test.skipIf(process.platform === "win32")("an answer while the agent is paused is known to come from another process", async () => {
  const answering = async () => {
    const started = spawn(process.execPath, ["-e", 'const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") }); console.log(server.port)'], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    pids.push(started.pid!);
    const port = Number(await new Promise<string>(resolve => started.stdout.once("data", (chunk: Buffer) => resolve(String(chunk)))));
    return { pid: started.pid!, probe: () => fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(500), headers: { connection: "close" } }).then(() => true, () => false) };
  };
  const [own, other] = [await answering(), await answering()];
  expect(await answersWithout(own.pid, own.probe)).toBe(false);
  expect(await answersWithout(own.pid, other.probe)).toBe(true);
  expect(await own.probe()).toBe(true);
});

test("uninstall stops the agents that Run Phantom started, and a dry run only names them", async () => {
  const { pid } = await agent();
  await rememberStartedAgent(state, "shop", pid);
  const uninstall = (dryRun: boolean) => runUninstall({ homeDir: home, cwd: home, dryRun, execPath: path.join(state, "bin", "runphantom"), platform: "linux", runCommand: () => ({ status: 0 }) });
  expect((await uninstall(true)).removed).toContain(`would stop replay agent shop pid ${pid}`);
  expect(alive(pid)).toBe(true);
  expect((await uninstall(false)).removed).toContain(`stopped replay agent shop pid ${pid}`);
  expectEnded(pid);
  expect(existsSync(startedAgentsDir(state))).toBe(false);
}, 60_000);
