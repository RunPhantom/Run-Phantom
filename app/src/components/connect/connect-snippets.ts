export type LocalRuntime = "source" | "binary";

export interface LocalService {
  port: number;
  /** OTLP/HTTP traces endpoint on this machine, e.g. http://127.0.0.1:5947/v1/traces */
  endpoint: string;
  /** "binary" for an installed `runphantom`, "source" for a checkout started with Bun. */
  runtime: LocalRuntime;
}

export const DEFAULT_LOCAL_PORT = 5947;
export const PORT_PLACEHOLDER = "<port>";

/**
 * What the CLI commands need to know. `port` is null until the service has reported it:
 * the commands then carry a visible `RUNPHANTOM_PORT=<port>` instead of assuming 5947.
 */
export interface CliTarget {
  port: number | null;
  runtime: LocalRuntime;
}
export const ENDPOINT_VARIABLE = "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT";
export const EXAMPLE_MODEL = "gpt-5.4-nano";
export const EXAMPLE_PROMPT = "Where is order A1002?";

export type ConnectTabId = "typescript" | "python" | "opentelemetry" | "curl" | "coding-agents";

export const CONNECT_TABS: readonly { id: ConnectTabId; label: string }[] = [
  { id: "typescript", label: "TypeScript / Node" },
  { id: "python", label: "Python" },
  { id: "opentelemetry", label: "OpenTelemetry" },
  { id: "curl", label: "curl" },
  { id: "coding-agents", label: "Coding agents" },
];

export function isConnectTab(value: string | null): value is ConnectTabId {
  return CONNECT_TABS.some(tab => tab.id === value);
}

export function endpointForPort(port: number): string {
  return `http://127.0.0.1:${port}/v1/traces`;
}

/**
 * The CLI command for this install. A source checkout links `runphantom-dev` into its own
 * node_modules, so `bun x runphantom-dev` only resolves inside the Run Phantom folder.
 * The CLI finds the local service by RUNPHANTOM_PORT; without it, a non-default port is
 * missed and the CLI starts a second service on 5947.
 */
export function cliCommand(service: CliTarget, args: string): string {
  const program = service.runtime === "binary" ? "runphantom" : "bun x runphantom-dev";
  const port = service.port === DEFAULT_LOCAL_PORT ? "" : `RUNPHANTOM_PORT=${service.port ?? PORT_PLACEHOLDER} `;
  return `${port}${program} ${args}`;
}

/** Breaks a long one-line command before its flags so it reads without scrolling; still pastes as one command. */
export function wrapCommand(command: string, width = 76): string {
  if (command.length <= width) return command;
  const flags = command.indexOf(" --");
  if (flags < 0) return command;
  return `${command.slice(0, flags)} \\\n  ${command.slice(flags + 1)}`;
}

export function envSnippet(endpoint: string): string {
  return `${ENDPOINT_VARIABLE}=${endpoint}`;
}

export function exampleCommand(endpoint: string): string {
  return [
    "cd examples/tool-agent",
    `${ENDPOINT_VARIABLE}=${endpoint} \\`,
    `  bun agent.ts --provider openai --model ${EXAMPLE_MODEL} --prompt "${EXAMPLE_PROMPT}"`,
  ].join("\n");
}

/** Without the two `none`, Python's auto-instrumentation looks for a gRPC exporter, fails and sends no traces at all. */
const sharedEnv = (endpoint: string) => [
  `export ${ENDPOINT_VARIABLE}=${endpoint}`,
  "export OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf",
  "export OTEL_METRICS_EXPORTER=none OTEL_LOGS_EXPORTER=none",
  "export OTEL_SERVICE_NAME=my-agent",
];
export function openTelemetryEnv(endpoint: string): string {
  return [...sharedEnv(endpoint), "export OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true"].join("\n");
}
/** `httpx` and the limit on `opentelemetry-util-genai` are needed: without them the package records no model call and says nothing. */
export function openAiPythonEnv(endpoint: string): string {
  return [
    "pip install openai httpx opentelemetry-distro opentelemetry-exporter-otlp-proto-http \\",
    "  opentelemetry-instrumentation-openai-v2 'opentelemetry-util-genai<1'",
    ...sharedEnv(endpoint),
    "export OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=span_only",
    "export OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental",
    "opentelemetry-instrument python agent.py",
  ].join("\n");
}
export function agentStepSnippet(): string {
  return `import json
from opentelemetry import trace

tracer = trace.get_tracer("my-agent")
TOOLS = [{"type": "function", "name": "lookup_order", "description": "Find an order by its number"}]

with tracer.start_as_current_span("invoke_agent my-agent", attributes={
    "gen_ai.operation.name": "invoke_agent",
    "gen_ai.agent.name": "my-agent",
    "gen_ai.tool.definitions": json.dumps(TOOLS),
}):
    ...  # your agent runs here, and around each tool call:
    with tracer.start_as_current_span("execute_tool lookup_order", attributes={
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": "lookup_order",
        "gen_ai.tool.call.arguments": json.dumps({"orderId": "A1002"}),
    }) as step:
        result = {"ships": "tomorrow"}  # your tool
        step.set_attribute("gen_ai.tool.call.result", json.dumps(result))
`;
}

export function typescriptSnippet(endpoint: string): string {
  return `// runphantom.ts — no dependencies. Bun, or Node 23.6+.
const ENDPOINT = process.env.${ENDPOINT_VARIABLE} ?? "${endpoint}";

const hex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2, "0")).join("");
const value = (v: string | number) => (typeof v === "number" ? { intValue: String(v) } : { stringValue: v });
export const message = (role: string, content: string) => JSON.stringify([{ role, parts: [{ type: "text", content }] }]);

/** Call it once for each run of your agent. All steps then appear in one run. */
export function startRun(agent: string, input: string) {
  const traceId = hex(16), rootId = hex(8), runStartedAt = Date.now();
  // Set by "runphantom eval exec", which starts your agent once for each test case.
  const testRun = process.env.RUNPHANTOM_RUN_ID;
  async function send(spanId: string, name: string, attributes: Record<string, string | number>, startedAt: number, error?: string) {
    const span = {
      traceId, spanId, ...(spanId === rootId ? {} : { parentSpanId: rootId }), name, kind: 1,
      status: error ? { code: 2, message: error } : { code: 1 },
      startTimeUnixNano: \`\${startedAt}000000\`,
      endTimeUnixNano: \`\${Date.now()}000000\`,
      attributes: Object.entries({ ...attributes, ...(testRun ? { "runphantom.event.id": testRun } : {}) }).map(([key, v]) => ({ key, value: value(v) })),
    };
    const resource = { attributes: [{ key: "service.name", value: value(agent) }] };
    const response = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resourceSpans: [{ resource, scopeSpans: [{ spans: [span] }] }] }),
    });
    if (!response.ok) throw new Error(\`Run Phantom answered \${response.status}\`);
  }
  return {
    /** After each model or tool call. */
    step: (name: string, attributes: Record<string, string | number>, startedAt: number, error?: string) =>
      send(hex(8), name, attributes, startedAt, error),
    /** Once, at the end. Until then the run counts as unfinished. */
    finish: (output: string, error?: string) => send(rootId, \`invoke_agent \${agent}\`, {
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": agent,
      "runphantom.event.name": agent,
      "gen_ai.input.messages": message("user", input),
      "gen_ai.output.messages": message("assistant", output),
    }, runStartedAt, error),
  };
}

// Example: one run with one model call. Remove it before you import this file.
const question = "Where is order A1002?";
const run = startRun("my-agent", question);
const startedAt = Date.now();
const answer = "It ships tomorrow."; // your model's reply
// The tools your agent has. With them, Run Phantom can tell when a reply claims work that no tool did.
const tools = [{ type: "function", name: "lookup_order", description: "Find an order by its number" }];
await run.step("chat ${EXAMPLE_MODEL}", {
  "gen_ai.operation.name": "chat",
  "gen_ai.request.model": "${EXAMPLE_MODEL}",
  "gen_ai.input.messages": message("user", question),
  "gen_ai.output.messages": message("assistant", answer),
  "gen_ai.tool.definitions": JSON.stringify(tools),
  // For tokens and cost, add the counts from your model's reply:
  // "gen_ai.usage.input_tokens": 120, "gen_ai.usage.output_tokens": 8,
}, startedAt);
// After a tool call:
// await run.step("execute_tool lookup_order", {
//   "gen_ai.operation.name": "execute_tool",
//   "gen_ai.tool.name": "lookup_order",
//   "gen_ai.tool.call.arguments": JSON.stringify({ orderId: "A1002" }),
//   "gen_ai.tool.call.result": JSON.stringify({ ships: "tomorrow" }),
// }, toolStartedAt);
await run.finish(answer);
console.log(\`Sent. See it at \${new URL("/runs", ENDPOINT)}\`);
`;
}

export function pythonSnippet(endpoint: string): string {
  return `# runphantom.py — standard library only. Python 3.8+.
import json, os, secrets, time, urllib.request

ENDPOINT = os.environ.get("${ENDPOINT_VARIABLE}", "${endpoint}")

def value(v):
    return {"intValue": str(v)} if isinstance(v, int) else {"stringValue": str(v)}

def message(role, content):
    return json.dumps([{"role": role, "parts": [{"type": "text", "content": content}]}])

class Run:
    """One run of your agent. All its steps appear in one run."""

    def __init__(self, agent, input):
        self.agent, self.input, self.started_ns = agent, input, time.time_ns()
        self.trace_id, self.root_id = secrets.token_hex(16), secrets.token_hex(8)
        # Set by "runphantom eval exec", which starts your agent once for each test case.
        self.test_run = os.environ.get("RUNPHANTOM_RUN_ID")

    def step(self, name, attributes, started_ns, error=None):
        """Call it after each model or tool call."""
        self._send(secrets.token_hex(8), name, attributes, started_ns, error)

    def finish(self, output, error=None):
        """Call it once, at the end. Until then the run counts as unfinished."""
        self._send(self.root_id, "invoke_agent " + self.agent, {
            "gen_ai.operation.name": "invoke_agent",
            "gen_ai.agent.name": self.agent,
            "runphantom.event.name": self.agent,
            "gen_ai.input.messages": message("user", self.input),
            "gen_ai.output.messages": message("assistant", output),
        }, self.started_ns, error)

    def _send(self, span_id, name, attributes, started_ns, error):
        if self.test_run:
            attributes = {**attributes, "runphantom.event.id": self.test_run}
        span = {
            "traceId": self.trace_id, "spanId": span_id, "name": name, "kind": 1,
            "status": {"code": 2, "message": error} if error else {"code": 1},
            "startTimeUnixNano": str(started_ns), "endTimeUnixNano": str(time.time_ns()),
            "attributes": [{"key": k, "value": value(v)} for k, v in attributes.items()],
        }
        if span_id != self.root_id:
            span["parentSpanId"] = self.root_id
        resource = {"attributes": [{"key": "service.name", "value": value(self.agent)}]}
        body = {"resourceSpans": [{"resource": resource, "scopeSpans": [{"spans": [span]}]}]}
        request = urllib.request.Request(
            ENDPOINT, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"}
        )
        urllib.request.urlopen(request, timeout=5).read()

# Example: one run with one model call. Remove it before you import this file.
question = "Where is order A1002?"
run = Run("my-agent", question)
started = time.time_ns()
answer = "It ships tomorrow."  # your model's reply
# The tools your agent has. With them, Run Phantom can tell when a reply claims work that no tool did.
tools = [{"type": "function", "name": "lookup_order", "description": "Find an order by its number"}]
run.step("chat ${EXAMPLE_MODEL}", {
    "gen_ai.operation.name": "chat",
    "gen_ai.request.model": "${EXAMPLE_MODEL}",
    "gen_ai.input.messages": message("user", question),
    "gen_ai.output.messages": message("assistant", answer),
    "gen_ai.tool.definitions": json.dumps(tools),
    # For tokens and cost, add the counts from your model's reply:
    # "gen_ai.usage.input_tokens": 120, "gen_ai.usage.output_tokens": 8,
}, started)
# After a tool call:
# run.step("execute_tool lookup_order", {
#     "gen_ai.operation.name": "execute_tool",
#     "gen_ai.tool.name": "lookup_order",
#     "gen_ai.tool.call.arguments": json.dumps({"orderId": "A1002"}),
#     "gen_ai.tool.call.result": json.dumps({"ships": "tomorrow"}),
# }, tool_started)
run.finish(answer)
print("Sent. See it at " + ENDPOINT.replace("/v1/traces", "/runs"))
`;
}

/** POSIX shell; `openssl` and `date +%s` exist on macOS and Linux. */
export function curlSnippet(endpoint: string): string {
  const span = `{"traceId":"'"$(openssl rand -hex 16)"'","spanId":"'"$(openssl rand -hex 8)"'","name":"Hello from curl","kind":1,`
    + `"startTimeUnixNano":"'"$(date +%s)"'000000000","endTimeUnixNano":"'"$(date +%s)"'500000000","status":{"code":1}}`;
  const body = `{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"curl"}}]},"scopeSpans":[{"spans":[${span}]}]}]}`;
  return [
    `curl -sS -X POST ${endpoint} \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -d '${body}'`,
  ].join("\n");
}

export interface CodingAgentGuide {
  id: "claude-code" | "codex" | "cursor";
  name: string;
  command: string;
  then: string;
  fullCapture?: string;
}

const PROJECT = "/path/to/your/project";
/** `mkdir -m` leaves an existing folder's mode alone, so the chmod still runs. */
const PRIVATE_STATE_DIR = "mkdir -p -m 700 ~/.runphantom && chmod 700 ~/.runphantom";

export function codingAgentGuides(service: CliTarget): CodingAgentGuide[] {
  const codexPort = service.port === DEFAULT_LOCAL_PORT ? "" : ` --port ${service.port ?? PORT_PLACEHOLDER}`;
  return [
    {
      id: "claude-code",
      name: "Claude Code",
      command: wrapCommand(cliCommand(service, `hooks install claude --global --cwd ${PROJECT}`)),
      then: "Start a new Claude Code session in that project. Each session appears here as a run.",
      fullCapture: wrapCommand(cliCommand(service, `hooks install claude --local --cwd ${PROJECT} --full --consent-full`)),
    },
    {
      id: "codex",
      name: "Codex",
      command: `${PRIVATE_STATE_DIR} &&\n${wrapCommand(cliCommand(service, `hooks install codex --local --cwd ${PROJECT} --full --consent-full${codexPort}`))}`,
      then: "Codex capture needs Run Phantom's state folder to exist and be private to you, hence the mkdir and chmod. Then open Codex in that project, run /hooks and trust the new hooks. Capture is per project and includes message content.",
    },
    {
      id: "cursor",
      name: "Cursor",
      command: wrapCommand(cliCommand(service, `hooks install cursor --local --cwd ${PROJECT}`)),
      then: "Reopen the project in Cursor. Sessions, prompts and tool calls appear here as runs.",
      fullCapture: wrapCommand(cliCommand(service, `hooks install cursor --local --cwd ${PROJECT} --full --consent-full`)),
    },
  ];
}

export function setupCommand(service: CliTarget): string {
  return cliCommand(service, `setup --global --cwd ${PROJECT}`);
}
