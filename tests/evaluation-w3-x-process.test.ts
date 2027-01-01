import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { commandLabel, showCommand, showUsd } from "../src/evaluations/command-cli";
import { commandEnvironment } from "../src/evaluations/command-environment";
import { askInTerminal, readLine } from "../src/evaluations/ask";
import { CommandProcess, findProgram } from "../src/evaluations/command-process";
import { holdLifeline, openLifelines } from "./helpers/lifeline";

let directory: string, lifelines: Awaited<ReturnType<typeof openLifelines>>;
beforeEach(async () => { lifelines = await openLifelines(); directory = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-command-")); });
afterEach(() => { lifelines.close(); rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
const env = () => Object.fromEntries(Object.entries(process.env).filter((item): item is [string, string] => item[1] !== undefined));
const script = (name: string, source: string) => { const file = path.join(directory, name); writeFileSync(file, source); return file; };
const start = (file: string, args: string[] = [], input = "", graceMs = 300) => new CommandProcess({ program: process.execPath, args: ["--no-env-file", file, ...args], cwd: directory, env: env(), input }, { graceMs, leftoverMs: 300 });

describe("starting a command", () => {
  test("passes arguments and input on exactly as they are, without a shell", async () => {
    const hostile = ["$(touch pwned)", "`touch pwned`", "; touch pwned", "a b", "%PATH%", "$HOME", "*", "\"quoted\" 'text'", "a\nb", "", "--", "\\", "^&|<>"];
    const input = "$(touch pwned) `touch pwned` ; touch pwned\n\"quotes\" ünïcode 🙂 %PATH% \\ end";
    const file = script("echo.ts", `await Bun.write("seen.json", JSON.stringify({ args: process.argv.slice(2), input: await Bun.stdin.text() }));`);
    expect(await start(file, hostile, input).exited).toMatchObject({ started: true, exitCode: 0 });
    expect(JSON.parse(readFileSync(path.join(directory, "seen.json"), "utf8"))).toEqual({ args: hostile, input });
    expect(existsSync(path.join(directory, "pwned"))).toBe(false);
  });

  test("reports how it ended, also when it never read its input", async () => {
    expect(await start(script("exit.ts", "process.exit(7)"), [], "x".repeat(2_000_000)).exited).toEqual({ started: true, exitCode: 7, signal: null, leftovers: false });
    const missing = new CommandProcess({ program: path.join(directory, "missing"), args: [], cwd: directory, env: env(), input: "" });
    expect(await missing.exited).toMatchObject({ started: false });
    await missing.stop(); missing.kill();
  });

  const tree = (stubborn: boolean, waits: boolean) => {
    const child = script("child.ts", `${stubborn ? `process.on("SIGTERM", () => {});` : ""} ${holdLifeline(lifelines.port, "child")} await Bun.write("child.ready", "yes"); setInterval(() => {}, 1000);`);
    return script("parent.ts", `import { spawn } from "node:child_process"; ${holdLifeline(lifelines.port, "parent")} const child = spawn(process.execPath, ["--no-env-file", ${JSON.stringify(child)}], { stdio: "ignore" });
      ${waits ? "setInterval(() => {}, 1000);" : `child.unref(); while (!(await Bun.file("child.ready").exists())) await Bun.sleep(10); process.exit(0);`}`);
  };
  for (const stubborn of [false, true]) test(`stops the processes it started${stubborn ? ", even one that ignores the request" : ""}`, async () => {
    const command = start(tree(stubborn, true));
    await lifelines.started(2);
    expect(lifelines.running).toBe(2);
    await command.stop();
    expect(await command.exited).toMatchObject({ started: true });
    await lifelines.allEnded();
  }, 40_000);

  test("a second stop does not wait", async () => {
    const command = start(tree(true, true), [], "", 30_000);
    await lifelines.started(2);
    const before = performance.now();
    void command.stop(); await command.stop(); await command.exited;
    expect(performance.now() - before).toBeLessThan(10_000);
    await lifelines.allEnded();
  }, 40_000);

  test("ends what a finished command left running, so it cannot touch the next case", async () => {
    const command = start(tree(false, false));
    // On Windows, Bun ends its own children together with itself.
    expect(await command.exited).toEqual({ started: true, exitCode: 0, signal: null, leftovers: process.platform !== "win32" });
    expect(lifelines.seen).toBe(2);
    await lifelines.allEnded();
  }, 40_000);

  test("the end of the command is known before its background work is over", async () => {
    const command = start(tree(false, false)), before = performance.now();
    await command.ended; const ended = performance.now() - before; await command.exited;
    if (process.platform !== "win32") expect(performance.now() - before - ended).toBeGreaterThan(250);
  });
});

describe("a command that is hard to stop or to start", () => {
  const posix = process.platform !== "win32";
  test("a process in a session of its own is found, also one that hides its environment", async () => {
    if (process.platform !== "linux") return;
    const child = script("child.ts", `${holdLifeline(lifelines.port, "child")} await Bun.write("child.ready", "yes"); setInterval(() => {}, 1000);`), runId = crypto.randomUUID();
    const parent = (hides: boolean) => script("parent.ts", `import { spawn } from "node:child_process"; spawn(process.execPath, ["--no-env-file", ${JSON.stringify(child)}], { stdio: "ignore", detached: true${hides ? ", env: {}" : ""} }).unref(); while (!(await Bun.file("child.ready").exists())) await Bun.sleep(10); if (process.argv[2]) setInterval(() => {}, 1000);`);
    for (const args of [[], ["wait"]]) for (const hides of [false, true]) {
      rmSync(path.join(directory, "child.ready"), { force: true });
      const before = lifelines.seen;
      const command = new CommandProcess({ program: process.execPath, args: ["--no-env-file", parent(hides), ...args], cwd: directory, env: { ...env(), RUNPHANTOM_RUN_ID: runId }, input: "" }, { graceMs: 300, leftoverMs: 300 });
      await lifelines.started(before + 1);
      if (args.length) await command.stop();
      expect(await command.exited).toMatchObject({ started: true });
      await lifelines.allEnded();
    }
  });
  test("a script without a first line, or with a wrong one, says what is missing", async () => {
    if (!posix) return;
    for (const [source, reason] of [["echo hi\n", "name its interpreter first"], ["#!/no/such/program\n", "the interpreter in the first line of"]]) {
      const file = script("odd", source); chmodSync(file, 0o755);
      const exit = await new CommandProcess({ program: file, args: [], cwd: directory, env: env(), input: "" }).exited;
      expect(exit).toMatchObject({ started: false, reason: expect.stringContaining(reason) });
    }
  });
});

describe("asking a person", () => {
  test("only the first line is the answer, and no line is no answer", () => {
    for (const [typed, answer] of [["y\r\n", "y"], ["yes\nmore", "yes"], ["\n", ""], ["", ""], ["y", ""], [`${"y".repeat(9_000)}\n`, ""]]) {
      const file = openSync(script("typed", typed), "r");
      try { expect(readLine(file)).toBe(answer); } finally { closeSync(file); }
    }
    expect(readLine(987_654)).toBe("");
  });
  test("a question that was interrupted before is never a yes", async () => { expect(await askInTerminal("", { signal: AbortSignal.abort() })).toBe(""); });
});

describe("what is shown and saved about a command", () => {
  test("the shown line means the same in a shell", () => {
    expect(showCommand(["bun", "agent.ts", "--name=a"], "linux")).toBe("bun agent.ts --name=a");
    const words = ["$HOME `x`", "it's", "a\\b", "", "*"];
    if (process.platform !== "win32") expect(Bun.spawnSync(["sh", "-c", `printf '%s\\n' ${showCommand(words)}`]).stdout.toString()).toBe(words.map(word => `${word}\n`).join(""));
    expect(showCommand(["C:\\bun.exe", "a b"], "win32")).toBe('C:\\bun.exe "a b"');
  });
  test("a saved name never holds an argument that could be secret", () => {
    for (const [words, name] of [[["bun", "agent.ts", "--key", "abc"], "bun agent.ts"], [["env", "DB_PASS=hunter2", "python3", "src/agent.py"], "python3 agent.py"], [["python3", "agent.py", "sk-SECRET"], "python3 agent.py"], [["./run-agent", "hunter2"], "run-agent"], [["bun", "run", "start"], "bun"], [["C:\\tools\\bun.exe", "agent.ts"], "bun.exe agent.ts"],
      [["mytool", "--mail", "jane@example.rs"], "mytool"], [["env", "-i", "bun", "agent.ts"], "bun agent.ts"]] as const) expect(commandLabel(words, word => word.includes("agent."))).toBe(name);
    expect([0, 0.015, 0.1, 1, 0.000093].map(showUsd)).toEqual(["0.00 USD", "0.015 USD", "0.10 USD", "1.00 USD", "0.000093 USD"]);
  });
});

describe("finding the program", () => {
  test("uses the PATH or the given place, and names what is wrong", () => {
    // Windows paths hold the colon that separates places on other systems.
    if (process.platform === "win32") return;
    const file = script("tool", "#!/bin/sh\n"); chmodSync(file, 0o755); writeFileSync(path.join(directory, "plain"), "");
    expect(findProgram("tool", "/", { PATH: directory }, "linux")).toEqual({ path: file });
    expect(findProgram("./tool", directory, {}, "linux")).toEqual({ path: file });
    expect(findProgram("plain", directory, { PATH: directory }, "linux")).toMatchObject({ problem: expect.stringContaining("not found on your PATH") });
    expect(findProgram("./none", directory, {}, "linux")).toMatchObject({ problem: expect.stringContaining("does not exist") });
    expect(findProgram("tool; ls", directory, { PATH: directory }, "linux")).toHaveProperty("problem");
  });
  test("on Windows, takes a program and refuses a script that would need a shell", () => {
    for (const name of ["bun.exe", "npx.cmd"]) writeFileSync(path.join(directory, name), "");
    expect(findProgram("bun", directory, { Path: directory }, "win32")).toEqual({ path: path.join(directory, "bun.exe") });
    for (const name of ["npx", "npx.cmd"]) expect(findProgram(name, directory, { Path: directory }, "win32")).toMatchObject({ problem: expect.stringContaining("through a shell") });
    expect(findProgram("none", directory, { Path: directory }, "win32")).toMatchObject({ problem: "The program none was not found." });
  });
});

describe("the environment of a command", () => {
  const target = { origin: "http://127.0.0.1:5947", runId: "0d0f0b8a-5a0e-4a53-9a43-0d7e9f5f6c11" };
  test("sends the trace here under this run's ID, and keeps everything else", () => {
    const result = commandEnvironment({ HOME: "/srv/a", EMPTY: "", UNSET: undefined, OTEL_RESOURCE_ATTRIBUTES: "service.name=shop, runphantom.event.id=old ,team=a", NO_PROXY: "corp.example",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.example", OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "grpc", OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example" }, target, "linux");
    expect(result).toEqual({ HOME: "/srv/a", EMPTY: "", OTEL_RESOURCE_ATTRIBUTES: `service.name=shop,team=a,runphantom.event.id=${target.runId}`, RUNPHANTOM_RUN_ID: target.runId,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:5947/v1/traces", OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf", OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example",
      NO_PROXY: "corp.example,127.0.0.1,localhost,::1", no_proxy: "corp.example,127.0.0.1,localhost,::1" });
  });
  test("names no run for a server that takes many", () => {
    const result = commandEnvironment({ RUNPHANTOM_RUN_ID: "old", OTEL_RESOURCE_ATTRIBUTES: "runphantom.event.id=old" }, { origin: "http://localhost:6301" }, "linux");
    expect(result).toMatchObject({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://localhost:6301/v1/traces", OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf" });
    expect(Object.keys(result).filter(name => ["RUNPHANTOM_RUN_ID", "OTEL_RESOURCE_ATTRIBUTES"].includes(name))).toEqual([]);
  });
  test("keeps a proxy that was switched off for everything switched off", () => {
    expect(commandEnvironment({ NO_PROXY: "*" }, target, "linux")).toMatchObject({ NO_PROXY: "*", no_proxy: "*" });
  });
  test("drops what would lose the trace or join it to another one", () => {
    const lost = { TRACEPARENT: "00-1-2-01", TRACESTATE: "a=b", OTEL_SDK_DISABLED: "true", OTEL_TRACES_EXPORTER: "none", OTEL_TRACES_SAMPLER: "always_off", OTEL_TRACES_SAMPLER_ARG: "0.1", OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT: "5", OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT: "5", OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT: "1", OTEL_NODE_RESOURCE_DETECTORS: "none", OTEL_CONFIG_FILE: "a.yaml" };
    expect(Object.keys(commandEnvironment(lost, target, "linux")).filter(name => name in lost)).toEqual([]);
  });
  test("on Windows, replaces a variable whatever its spelling", () => {
    const result = commandEnvironment({ Path: "C:\\bin", Otel_Resource_Attributes: "service.name=shop", traceparent: "00-1-2-01", no_proxy: "a" }, target, "win32");
    expect(Object.keys(result).sort()).toEqual(["NO_PROXY", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL", "OTEL_RESOURCE_ATTRIBUTES", "Path", "RUNPHANTOM_RUN_ID"]);
    expect(result.OTEL_RESOURCE_ATTRIBUTES).toStartWith("service.name=shop,");
  });
});
