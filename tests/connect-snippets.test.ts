import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseOtlpRequest } from "../src/parse";
import {
  cliCommand, startCommand, projectCommand, codingAgentGuides, curlSnippet, endpointForPort, envSnippet, exampleCommand, isConnectTab, openTelemetryEnv,
  pythonSnippet, setupCommand, setupPrompt, typescriptSnippet, wrapCommand,
} from "../app/src/components/connect/connect-snippets";
import { TEST_RUN_NAME, buildTestTrace, sendTestTrace } from "../app/src/components/connect/test-span";
import { readLocalService } from "../app/src/shell/otlp";

const posix = process.platform !== "win32";
let server: ReturnType<typeof Bun.serve>;
let received: { contentType: string | null; body: unknown }[] = [];
let workdir: string;

beforeAll(() => {
  workdir = mkdtempSync(path.join(tmpdir(), "rp-connect-snippets-"));
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/traces" || request.method !== "POST") return new Response("no", { status: 404 });
      received.push({ contentType: request.headers.get("content-type"), body: await request.json() });
      return Response.json({ ok: true });
    },
  });
});

afterAll(async () => {
  await server.stop(true);
  rmSync(workdir, { recursive: true, force: true });
});

function endpoint() { return endpointForPort(server.port!); }

/** Async: the capture server shares this event loop, so a blocking spawn would never be answered. */
async function run(command: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(command, { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return { status, stderr };
}

/** The daemon's own parser: what it accepts is what the snippet must produce. */
function lastParsed() {
  const last = received.at(-1);
  expect(last?.contentType).toContain("application/json");
  const spans = parseOtlpRequest(last!.body);
  expect(spans.length).toBeGreaterThan(0);
  for (const span of spans) {
    expect(span.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(span.endTimeMs).toBeGreaterThanOrEqual(span.startTimeMs);
    expect(Math.abs(span.startTimeMs - Date.now())).toBeLessThan(60_000);
  }
  return spans;
}

describe("connect commands", () => {
  test("a source checkout names its own folder in every command, and a non-default port", () => {
    expect(cliCommand({ port: 5947, runtime: "source" }, "setup --global")).toBe('bun --cwd="/path/to/Run-Phantom" src/index.ts setup --global');
    expect(cliCommand({ port: 6540, runtime: "source" }, "setup --global")).toBe('RUNPHANTOM_PORT=6540 bun --cwd="/path/to/Run-Phantom" src/index.ts setup --global');
    expect(cliCommand({ port: 5947, runtime: "source", folder: "/opt/Run-Phantom" }, "status")).toBe('bun --cwd="/opt/Run-Phantom" src/index.ts status');
    expect(cliCommand({ port: 5947, runtime: "source", folder: "C:\\Users\\a\\Run-Phantom" }, "status")).toBe('bun --cwd="C:\\Users\\a\\Run-Phantom" src/index.ts status');
    expect(cliCommand({ port: 5947, runtime: "binary" }, "setup --global")).toBe("runphantom setup --global");
    expect(cliCommand({ port: 5947, runtime: "binary", program: "/opt/bin/runphantom" }, "connect --print=guide")).toBe("/opt/bin/runphantom connect --print=guide");
    expect(setupCommand({ port: 6540, runtime: "binary" })).toBe("RUNPHANTOM_PORT=6540 runphantom setup --global --cwd /path/to/your/project");
  });

  test.skipIf(!posix)("the shell reads the folder as it is written", async () => {
    for (const folder of ["/pay $HOME/it's `here`", "/a b/\"c\"", "/back\\slash!"]) {
      const command = cliCommand({ port: 5947, runtime: "source", folder }, "status").replace(/^bun /, "printf '%s\\n' ");
      const child = Bun.spawn(["sh", "-c", command], { stdout: "pipe" });
      expect((await new Response(child.stdout).text()).split("\n")[0]).toBe(`--cwd=${folder}`);
    }
  });

  test("the start command for a terminal has the PowerShell form on Windows", () => {
    const service = { endpoint: "", runtime: "source", folder: "C:\\my work\\Run-Phantom", windows: true } as const;
    expect(startCommand({ ...service, port: 6503 })).toBe('$env:RUNPHANTOM_PORT=6503; bun --cwd="C:\\my work\\Run-Phantom" src/index.ts start');
    expect(startCommand({ ...service, port: 5947 })).toBe('bun --cwd="C:\\my work\\Run-Phantom" src/index.ts start');
    expect(startCommand({ endpoint: "", runtime: "binary", program: "/opt/bin/runphantom", port: 6503 })).toBe("RUNPHANTOM_PORT=6503 /opt/bin/runphantom start");
  });

  test("a command for the person's own project never changes the folder", () => {
    const exec = (service: Parameters<typeof projectCommand>[0]) => projectCommand(service, "eval exec shop.json", "-- bun agent.ts");
    expect(exec({ port: 5947, runtime: "source", folder: "/my work/Run-Phantom" })).toBe('"/my work/Run-Phantom/bin/runphantom-dev" eval exec shop.json -- bun agent.ts');
    expect(exec({ port: 6540, runtime: "source", folder: "/opt/Run-Phantom" })).toBe('"/opt/Run-Phantom/bin/runphantom-dev" eval exec shop.json --url http://127.0.0.1:6540 -- bun agent.ts');
    expect(exec({ port: 5947, runtime: "source", folder: "C:\\my work\\Run-Phantom" })).toBe('bun "C:\\my work\\Run-Phantom\\src\\index.ts" eval exec shop.json -- bun agent.ts');
    expect(exec({ port: 5947, runtime: "binary" })).toBe("runphantom eval exec shop.json -- bun agent.ts");
    expect(exec({ port: 6540, runtime: "binary", program: "/opt/bin/runphantom" })).toBe("/opt/bin/runphantom eval exec shop.json --url http://127.0.0.1:6540 -- bun agent.ts");
    expect(exec({ port: null, runtime: "source" })).toBe('"/path/to/Run-Phantom/bin/runphantom-dev" eval exec shop.json --url http://127.0.0.1:<port> -- bun agent.ts');
  });

  test.skipIf(!posix)("the shell starts the file of a folder with spaces and quotes, and stays in the project", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "it's a \"$HOME\" folder ")), project = path.join(root, "my project");
    try {
      mkdirSync(path.join(root, "bin")); mkdirSync(project);
      writeFileSync(path.join(root, "bin", "runphantom-dev"), '#!/bin/sh\npwd -P\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
      const child = Bun.spawn(["sh", "-c", projectCommand({ port: 5947, runtime: "source", folder: root }, "eval exec shop.json", "-- bun agent.ts")], { cwd: project, stdout: "pipe" });
      expect((await new Response(child.stdout).text()).trim().split("\n")).toEqual([realpathSync(project), "eval", "exec", "shop.json", "--", "bun", "agent.ts"]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("an unknown port stays a visible placeholder instead of falling back to 5947", () => {
    expect(cliCommand({ port: null, runtime: "source" }, "setup --global")).toBe('RUNPHANTOM_PORT=<port> bun --cwd="/path/to/Run-Phantom" src/index.ts setup --global');
    const codex = codingAgentGuides({ port: null, runtime: "binary" })[1].command.replace(/ \\\n\s+/g, " ").replace(/&&\n/g, "&& ");
    expect(codex).toContain("RUNPHANTOM_PORT=<port> runphantom hooks install codex");
    expect(codex).toEndWith("--port <port>");
  });

  test("coding-agent commands match the CLI's accepted flags", () => {
    const [claude, codex, cursor] = codingAgentGuides({ port: 6540, runtime: "source" });
    const flat = (command: string) => command.replace(/ \\\n\s+/g, " ").replace(/&&\n/g, "&& ");
    expect(flat(claude.command)).toBe('RUNPHANTOM_PORT=6540 bun --cwd="/path/to/Run-Phantom" src/index.ts hooks install claude --global --cwd /path/to/your/project');
    expect(flat(codex.command)).toBe('mkdir -p -m 700 ~/.runphantom && chmod 700 ~/.runphantom && RUNPHANTOM_PORT=6540 bun --cwd="/path/to/Run-Phantom" src/index.ts hooks install codex --local --cwd /path/to/your/project --full --consent-full --port 6540');
    expect(flat(cursor.command)).toBe('RUNPHANTOM_PORT=6540 bun --cwd="/path/to/Run-Phantom" src/index.ts hooks install cursor --local --cwd /path/to/your/project');
    expect(flat(codingAgentGuides({ port: 5947, runtime: "binary" })[1].command)).toBe("mkdir -p -m 700 ~/.runphantom && chmod 700 ~/.runphantom && runphantom hooks install codex --local --cwd /path/to/your/project --full --consent-full");
    expect(flat(claude.fullCapture!)).toContain("--local --cwd /path/to/your/project --full --consent-full");
  });

  test.skipIf(!posix)("every multi-line coding-agent command parses as one shell command", async () => {
    for (const guide of codingAgentGuides({ port: 6540, runtime: "binary" })) {
      for (const command of [guide.command, guide.fullCapture].filter((value): value is string => !!value)) {
        expect((await run(["sh", "-n", "-c", command])).status).toBe(0);
      }
    }
  });

  test("long commands break before their flags and stay one shell command", () => {
    expect(wrapCommand("short --flag")).toBe("short --flag");
    const long = `program ${"x".repeat(80)} --one --two`;
    expect(wrapCommand(long)).toBe(`program ${"x".repeat(80)} \\\n  --one --two`);
    expect(wrapCommand("y".repeat(90))).toBe("y".repeat(90));
  });

  test("environment snippets name the real endpoint and an HTTP protocol", () => {
    expect(envSnippet("http://127.0.0.1:6540/v1/traces")).toBe("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:6540/v1/traces");
    const env = openTelemetryEnv("http://127.0.0.1:6540/v1/traces");
    expect(env).toContain("export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:6540/v1/traces");
    expect(env).toContain("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf");
    expect(exampleCommand("http://127.0.0.1:6540/v1/traces")).toContain("--provider openai --model gpt-5.4-nano");
  });

  test("only known tabs are accepted from the URL", () => {
    expect(isConnectTab("curl")).toBe(true);
    expect(isConnectTab("coding-agents")).toBe(true);
    expect(isConnectTab("rust")).toBe(false);
    expect(isConnectTab(null)).toBe(false);
  });
});

/** The steps of one agent are one run, and its first span ends it. */
function oneRun() {
  const [step, root, ...more] = received.flatMap(({ body }) => parseOtlpRequest(body));
  expect(more).toEqual([]);
  expect(step.name).toBe("chat gpt-5.4-nano");
  expect(root.name).toBe("invoke_agent my-agent");
  expect([root.traceId, root.spanId, root.parentSpanId, root.eventName]).toEqual([step.traceId, step.parentSpanId!, undefined, "my-agent"]);
  expect(root.startTimeMs).toBeLessThanOrEqual(step.startTimeMs);
  return step;
}
/** The tool call that the snippet shows as a comment. */
const withTool = (code: string, comment: RegExp, started: string) => code.replace(comment, "").replace(/toolStartedAt|tool_started/, started);

describe("snippets run as written", () => {
  test.skipIf(!posix)("curl", async () => {
    received = [];
    const result = await run(["sh", "-c", curlSnippet(endpoint())]);
    expect(result.status).toBe(0);
    const [span] = lastParsed();
    expect(span.name).toBe("Hello from curl");
  });

  test("TypeScript", async () => {
    received = [];
    const file = path.join(workdir, "runphantom.ts");
    writeFileSync(file, typescriptSnippet("http://127.0.0.1:1/unused"));
    const result = await run([process.execPath, file], { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint() });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    lastParsed();
    expect(oneRun().attributes["gen_ai.request.model"]).toBe("gpt-5.4-nano");
  });

  test.skipIf(!posix)("Python", async () => {
    received = [];
    const file = path.join(workdir, "runphantom.py");
    writeFileSync(file, pythonSnippet(endpoint()));
    const result = await run(["python3", file]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    lastParsed();
    oneRun();
  });

  test.each([["TypeScript", process.execPath, "named.ts", typescriptSnippet], ["Python", "python3", "named.py", pythonSnippet]] as const)("%s names every step after the test run that started it", async (language, program, name, snippet) => {
    if (language === "Python" && !posix) return;
    const file = path.join(workdir, name);
    writeFileSync(file, snippet(endpoint()));
    for (const [id, expected] of [["exec-run-1", "exec-run-1"], ["", undefined]] as const) {
      received = [];
      expect(await run([program, file], { RUNPHANTOM_RUN_ID: id })).toEqual({ status: 0, stderr: "" });
      const spans = received.flatMap(({ body }) => parseOtlpRequest(body));
      expect(spans.map(span => span.attributes["runphantom.event.id"])).toEqual([expected, expected]);
    }
  });

  test.each([["TypeScript", process.execPath, "tool.ts", typescriptSnippet, /^\/\/ (?=await run| {2}"gen|\})/gm, "startedAt"], ["Python", "python3", "tool.py", pythonSnippet, /^# (?=run\.step| {4}"gen|\})/gm, "started"]] as const)("%s keeps the tool call that it shows in the same run", async (language, program, name, snippet, comment, started) => {
    if (language === "Python" && !posix) return;
    received = [];
    const file = path.join(workdir, name);
    writeFileSync(file, withTool(snippet(endpoint()), comment, started));
    expect(await run([program, file])).toEqual({ status: 0, stderr: "" });
    const spans = received.flatMap(({ body }) => parseOtlpRequest(body));
    expect(spans.map(span => span.name)).toEqual(["chat gpt-5.4-nano", "lookup_order", "invoke_agent my-agent"]);
    expect(new Set(spans.map(span => span.traceId)).size).toBe(1);
    expect(spans.map(span => span.parentSpanId)).toEqual([spans[2].spanId, spans[2].spanId, undefined]);
  });
});

describe("one-paste setup", () => {
  test("the README shows the same text as the app", () => {
    // Git gives the file Windows line ends on Windows.
    expect(readFileSync(path.join(import.meta.dir, "../README.md"), "utf8").replaceAll("\r\n", "\n")).toContain(`\`\`\`text\n${setupPrompt()}\n\`\`\``);
  });

  test("a running service is used and never installed again", () => {
    const page = setupPrompt({ port: 6540, runtime: "source" });
    expect(page).toContain("http://127.0.0.1:6540. Do not install");
    expect(page).not.toContain("bun install");
    expect(page).toContain('     RUNPHANTOM_PORT=6540 bun --cwd="/path/to/Run-Phantom" src/index.ts connect --print=guide\n');
    expect(setupPrompt({ port: 5947, runtime: "binary" })).toContain("runphantom connect --print=guide");
  });

  test.each([["TypeScript", process.execPath, "off.ts", typescriptSnippet], ["Python", "python3", "off.py", pythonSnippet]] as const)("the %s helper never stops the agent", async (language, program, name, snippet) => {
    if (language === "Python" && !posix) return;
    const file = path.join(workdir, name);
    received = [];
    writeFileSync(file, snippet());
    expect(await run([program, file], { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "" })).toEqual({ status: 0, stderr: "" });
    expect(received).toEqual([]);
    const off = await run([program, file], { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:1/v1/traces" });
    expect(off.status).toBe(0);
    expect(off.stderr).toContain("Run Phantom");
    const talksOtherwise = net.createServer(socket => socket.end("SSH-2.0-OpenSSH_9.9\r\n"));
    await new Promise<void>(resolve => talksOtherwise.listen(0, "127.0.0.1", resolve));
    const strange = await run([program, file], { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpointForPort((talksOtherwise.address() as net.AddressInfo).port) });
    talksOtherwise.close();
    expect(strange.status).toBe(0);
    expect(strange.stderr).toContain("This run is not recorded");
  });

  test.each([
    ["TypeScript", process.execPath, "odd.ts", typescriptSnippet, `
const circular: Record<string, unknown> = { many: 10n }; circular.self = circular;
const odd = startRun("odd", "hi");
await odd.step("odd step", { a: circular as never, b: undefined as never, c: 0.5, d: 10n as never, result: { ok: false, error: "card declined" } as never, none: null as never, thrown: new Error("no funds") as never }, Date.now(), new Error("model is down"));
await odd.finish(Object.assign(Object.create(null), { many: 10n }), new Error("model is down"));
console.error("the agent goes on");`],
    ["Python", "python3", "odd.py", pythonSnippet, `
import datetime
circular = {"when": datetime.datetime.now()}; circular["self"] = circular
class Unreadable:
    def __str__(self): raise ValueError("no text")
for output in (circular, Unreadable(), {"when": datetime.datetime.now()}, b"x", object(), None):
    odd = Run("odd", "hi")
    odd.step("odd step", {"a": circular, "b": None, "c": 0.5, "d": True, "result": {"ok": False, "error": "card declined"}, "none": None, "thrown": ValueError("no funds")}, time.time_ns(), ConnectionError("model is down"))
    odd.finish(output, error=ConnectionError("model is down"))
Run("odd", "hi").step("odd step", None, 1)
print("the agent goes on", file=sys.stderr)`],
  ] as const)("the %s helper takes an error object and any answer", async (language, program, name, snippet, more) => {
    if (language === "Python" && !posix) return;
    const file = path.join(workdir, name);
    writeFileSync(file, snippet() + more);
    received = [];
    for (const address of [endpoint(), ""]) {
      const { status, stderr } = await run([program, file], { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: address });
      expect([status, stderr.trim().split("\n").at(-1), stderr.includes("refused"), stderr.includes("does not answer")]).toEqual([0, "the agent goes on", false, false]);
    }
    const spans = received.flatMap(({ body }) => parseOtlpRequest(body)).slice(2);
    expect(spans.length).toBe(language === "Python" ? 12 : 2);
    for (const span of spans) expect(JSON.stringify(span)).toContain("model is down");
    for (const step of spans.filter(span => span.name === "odd step")) expect(JSON.parse(step.attributes.result as string)).toEqual({ ok: false, error: "card declined" });
    for (const step of spans.filter(span => span.name === "odd step")) expect([step.attributes.none ?? "", step.attributes.thrown]).toEqual(["", language === "Python" ? "no funds" : "Error: no funds"]);
  }, 20_000);

  // Node 24 can send every request through the proxy of the environment. Bun can not, so only Node shows a missing own agent.
  test.skipIf(!Bun.which("node"))("the TypeScript helper keeps away from the proxy that Node takes from the environment", async () => {
    const file = path.join(workdir, "node.mjs"), proxied: string[] = [];
    writeFileSync(file, new Bun.Transpiler({ loader: "ts" }).transformSync(typescriptSnippet()));
    const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: request => { proxied.push(request.url); return Response.json({}); } }), through = `http://127.0.0.1:${proxy.port}`;
    received = [];
    const { status } = await run([Bun.which("node")!, file], { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: through, http_proxy: through, NO_PROXY: "", no_proxy: "", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint() });
    await proxy.stop(true);
    expect([status, proxied, received.length]).toEqual([0, [], 2]);
  }, 20_000);

  test.each([["TypeScript", process.execPath, "far.ts", typescriptSnippet], ["Python", "python3", "far.py", pythonSnippet]] as const)("the %s helper sends prompts to this computer only", async (language, program, name, snippet) => {
    if (language === "Python" && !posix) return;
    const file = path.join(workdir, name), proxied: string[] = [];
    writeFileSync(file, snippet());
    const proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: request => { proxied.push(request.url); return Response.json({}); } });
    const through = `http://127.0.0.1:${proxy.port}`, env = { HTTP_PROXY: through, http_proxy: through, HTTPS_PROXY: through, https_proxy: through, NO_PROXY: "", no_proxy: "" };
    received = [];
    for (const address of ["http://traces.example.com/v1/traces", "https://127.0.0.1.example.com/v1/traces", "http://127.0.0.1@example.com/v1/traces", "http://localhost.example.com:4318/v1/traces"]) {
      expect(await run([program, file], { ...env, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: address })).toEqual({ status: 0, stderr: "" });
    }
    expect(await run([program, file], { ...env, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint() })).toEqual({ status: 0, stderr: "" });
    await proxy.stop(true);
    expect([proxied, received.length]).toEqual([[], 2]);
  }, 20_000);
});

describe("browser test span", () => {
  test("is a two-step trace with no model call, posted to the OTLP route", async () => {
    received = [];
    const trace = buildTestTrace();
    await sendTestTrace(trace, (input, init) => fetch(new URL(String(input), `http://127.0.0.1:${server.port}`), init));
    const spans = lastParsed();
    expect(spans.map(span => span.name).sort()).toEqual(["Connection test", "ping"]);
    expect(spans.every(span => span.traceId === trace.traceId)).toBe(true);
    expect(spans.find(span => span.name === TEST_RUN_NAME)?.parentSpanId).toBeUndefined();
    expect(spans.some(span => span.model || span.inputTokens || span.outputTokens)).toBe(false);
  });

  test("reports the service's refusal instead of claiming success", async () => {
    const refusing = (async () => Response.json({ error: "forbidden" }, { status: 403 })) as unknown as typeof fetch;
    const failure = await sendTestTrace(buildTestTrace(), refusing).then(() => null, (error: unknown) => error);
    expect((failure as Error).message).toBe("forbidden");
  });
});

describe("local service", () => {
  const fake = (body: unknown) => (async () => Response.json(body)) as unknown as typeof fetch;
  test("reads port and runtime from /health", async () => {
    expect(await readLocalService(fake({ ok: true, service: "runphantom", port: 6540, runtime: "binary" })))
      .toEqual({ port: 6540, endpoint: "http://127.0.0.1:6540/v1/traces", runtime: "binary" });
    expect((await readLocalService(fake({ ok: true, service: "runphantom", port: 5947 }))).runtime).toBe("source");
    expect((await readLocalService(fake({ service: "runphantom", port: 5947, runtime: "source", folder: "/opt/Run-Phantom" }))).folder).toBe("/opt/Run-Phantom");
    expect((await readLocalService(fake({ service: "runphantom", port: 5947, runtime: "binary", program: "/opt/bin/runphantom" }))).program).toBe("/opt/bin/runphantom");
    expect(await readLocalService(fake({ service: "runphantom", port: 5947, windows: true, ownDatabase: true }))).toMatchObject({ windows: true, ownDatabase: true });
  });
});
