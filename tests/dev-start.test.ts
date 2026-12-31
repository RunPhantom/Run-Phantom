import { expect, test } from "bun:test";
import net from "node:net";
import path from "node:path";
import { chooseDevPorts, devCommands, withLoopbackDirect, type PortProbe } from "../scripts/dev";
import { isPortAnswering } from "../src/port-check";

const probe = (busy: number[], runPhantom: number[] = []): PortProbe => ({
  isFree: async port => !busy.includes(port) && !runPhantom.includes(port),
  isRunPhantom: async port => runPhantom.includes(port),
});

const refusal = (attempt: Promise<unknown>) => attempt.then(() => "started", (error: Error) => error.message);

test("development startup tells the daemon and the UI both ports", () => {
  const root = path.resolve("fixture with spaces", "repository");
  const ports = { RUNPHANTOM_PORT: "6221", RUNPHANTOM_UI_PORT: "6222" };
  expect(devCommands(root, { daemon: 6221, ui: 6222 })).toEqual([
    { label: "daemon", cmd: [process.execPath, "--watch", "src/index.ts", "serve"], cwd: root, env: { ...ports, RUNPHANTOM_DEV_UI_ORIGIN: "http://localhost:6222" } },
    { label: "UI", cmd: [process.execPath, "x", "vite", "--force"], cwd: path.join(root, "app"), env: { ...ports, BROWSERSLIST_IGNORE_OLD_DATA: "1" } },
  ]);
});

test("the default ports are used when both are free", async () => {
  expect(await chooseDevPorts({}, probe([]))).toEqual({ daemon: 5947, ui: 5948, notes: [] });
});

test("a busy default port moves only that process and never onto the other default", async () => {
  const daemonBusy = await chooseDevPorts({}, probe([5947]));
  expect(daemonBusy).toEqual({ daemon: 5949, ui: 5948, notes: ["Port 5947 is in use by another program, so the daemon uses 5949."] });
  const uiBusy = await chooseDevPorts({}, probe([5948]));
  expect(uiBusy).toEqual({ daemon: 5947, ui: 5949, notes: ["Port 5948 is in use by another program, so the UI uses 5949."] });
  const bothBusy = await chooseDevPorts({}, probe([5947, 5948]));
  expect([bothBusy.daemon, bothBusy.ui]).toEqual([5949, 5950]);
});

test("a chosen port is used exactly and the other process keeps clear of it", async () => {
  expect(await chooseDevPorts({ RUNPHANTOM_PORT: "5948" }, probe([]))).toMatchObject({ daemon: 5948, ui: 5949 });
  expect(await chooseDevPorts({ RUNPHANTOM_UI_PORT: "5947" }, probe([]))).toMatchObject({ daemon: 5949, ui: 5947 });
  expect(await refusal(chooseDevPorts({ RUNPHANTOM_PORT: "6100" }, probe([6100])))).toMatch("Port 6100 (RUNPHANTOM_PORT) is in use by another program");
  expect(await refusal(chooseDevPorts({ RUNPHANTOM_UI_PORT: "6101" }, probe([6101])))).toMatch("Port 6101 (RUNPHANTOM_UI_PORT) is in use by another program");
});

test.each(["abc", "0", "65536", "59.5", "-1"])("an invalid port %j is named instead of ignored", async value => {
  expect(await refusal(chooseDevPorts({ RUNPHANTOM_PORT: value }, probe([])))).toMatch(`RUNPHANTOM_PORT must be a port number from 1 to 65535, not "${value}"`);
  expect(await refusal(chooseDevPorts({ RUNPHANTOM_UI_PORT: value }, probe([])))).toMatch("RUNPHANTOM_UI_PORT must be a port number");
});

test("one port cannot serve both processes", async () => {
  expect(await refusal(chooseDevPorts({ RUNPHANTOM_PORT: "6100", RUNPHANTOM_UI_PORT: "6100" }, probe([])))).toMatch("different ports");
});

test("a running Run Phantom is reported with the command that stops it", async () => {
  expect(await refusal(chooseDevPorts({}, probe([], [5947])))).toMatch(/already running on port 5947[\s\S]*: bun x runphantom-dev stop/);
  expect(await refusal(chooseDevPorts({ RUNPHANTOM_PORT: "6100" }, probe([], [6100])))).toMatch("RUNPHANTOM_PORT=6100 bun x runphantom-dev stop");
});

test("a second copy with its own database starts beside the first", async () => {
  expect(await chooseDevPorts({ RUNPHANTOM_DB_PATH: "/tmp/second.db" }, probe([], [5947]))).toMatchObject({ daemon: 5949, ui: 5948 });
});

test("the real probe sees a listener that is not Run Phantom", async () => {
  const server = net.createServer(socket => socket.destroy());
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as net.AddressInfo;
    expect(await refusal(chooseDevPorts({ RUNPHANTOM_PORT: String(port) }))).toMatch(`Port ${port} (RUNPHANTOM_PORT) is in use by another program`);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("a listening port answers and a closed one does not", async () => {
  const server = net.createServer(socket => socket.destroy());
  await new Promise<void>(resolve => server.listen(0, "0.0.0.0", resolve));
  const { port } = server.address() as net.AddressInfo;
  try { expect(await isPortAnswering(port)).toBe(true); }
  finally { await new Promise(resolve => server.close(resolve)); }
  expect(await isPortAnswering(port)).toBe(false);
});

test("loopback requests bypass a proxy and keep the existing exceptions", () => {
  expect(withLoopbackDirect({})).toBe("localhost,127.0.0.1");
  expect(withLoopbackDirect({ no_proxy: "intranet.example" })).toBe("intranet.example,localhost,127.0.0.1");
  expect(withLoopbackDirect({ no_proxy: "a.example", NO_PROXY: "b.example" })).toBe("a.example,b.example,localhost,127.0.0.1");
});
