export const ENDPOINT_VARIABLE = "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT";
export const EXAMPLE_MODEL = "gpt-5.4-nano";

/** For a printed command. Single quotes only where the shell would read a sign of the name, because cmd.exe does not know them. */
export function quotedFolder(folder: string): string {
  return /^(?:[A-Za-z]:|\\\\)/.test(folder) || !/[$`"!\\]/.test(folder) ? `"${folder}"` : `'${folder.replaceAll("'", "'\\''")}'`;
}

/** For a person's terminal. PowerShell does not know `NAME=value command`. */
export function withPort(port: number | string, command: string, windows: boolean): string {
  return windows ? `$env:RUNPHANTOM_PORT=${port}; ${command}` : `RUNPHANTOM_PORT=${port} ${command}`;
}

/** For commands that work in the folder of the shell. `bun --cwd` would run them, and the user's own command, in this checkout. Windows has no bash for the file in `bin`. */
export function programInProject(folder: string): string {
  return /^(?:[A-Za-z]:|\\\\)/.test(folder) ? `bun ${quotedFolder(`${folder}\\src\\index.ts`)}` : quotedFolder(`${folder}/bin/runphantom-dev`);
}

/** Without an endpoint, the helper sends only when the variable is set, so that it can stay in code that is deployed. */
export function typescriptSnippet(endpoint?: string): string {
  return `// runphantom.ts — no dependencies. Bun, or Node 22.18+.
import { Agent, request } from "node:http";

const ADDRESS = process.env.${ENDPOINT_VARIABLE}${endpoint ? ` ?? "${endpoint}"` : ""};${endpoint ? "" : " // Not set: nothing is sent."}
// The variable can also name another service. Your prompts go to this computer only.
const ENDPOINT = /^http:\\/\\/(127\\.0\\.0\\.1|localhost|\\[::1\\]|host\\.docker\\.internal)(:\\d+)?\\//.test(ADDRESS ?? "") ? ADDRESS : undefined;
/** Not fetch: with HTTP_PROXY set, it would hand your prompts to that proxy. */
const post = (body: string) => new Promise<number>((resolve, reject) => {
  const sending = request(ENDPOINT!, { method: "POST", agent: new Agent(), signal: AbortSignal.timeout(2000), headers: { "Content-Type": "application/json" } },
    response => { response.resume(); resolve(response.statusCode ?? 0); });
  sending.on("error", reject);
  sending.end(body);
});

const hex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2, "0")).join("");
/** Objects become JSON, because Run Phantom can not read a tool result like "[object Object]". */
function text(v: unknown): string {
  try { if (typeof v === "object" && !(v instanceof Error)) return v ? JSON.stringify(v) : ""; } catch { /* Circular data, or a BigInt. */ }
  try { return String(v ?? ""); } catch { return "(not readable)"; }
}
const value = (v: unknown) => (Number.isInteger(v) ? { intValue: String(v) } : { stringValue: text(v) });
export function message(role: string, content: unknown): string {
  const json = (content: unknown) => JSON.stringify([{ role, parts: [{ type: "text", content }] }]);
  try { return json(content); } catch { return json(text(content)); }
}

/** Call it once for each run of your agent. All steps then appear in one run. */
export function startRun(agent: string, input: string) {
  const traceId = hex(16), rootId = hex(8), runStartedAt = Date.now();
  // Set by "runphantom eval exec", which starts your agent once for each test case.
  const testRun = process.env.RUNPHANTOM_RUN_ID;
  let off = !ENDPOINT;
  async function send(spanId: string, name: string, attributes: Record<string, string | number>, startedAt: number, error?: unknown): Promise<boolean> {
    if (off) return false;
    // A problem with the trace must never stop your agent.
    try {
      const span = {
        traceId, spanId, ...(spanId === rootId ? {} : { parentSpanId: rootId }), name, kind: 1,
        status: error ? { code: 2, message: String(error) } : { code: 1 },
        startTimeUnixNano: \`\${Math.trunc(startedAt)}000000\`,
        endTimeUnixNano: \`\${Date.now()}000000\`,
        attributes: Object.entries({ ...attributes, ...(testRun ? { "runphantom.event.id": testRun } : {}) }).map(([key, v]) => ({ key, value: value(v) })),
      };
      const resource = { attributes: [{ key: "service.name", value: value(agent) }] };
      const status = await post(JSON.stringify({ resourceSpans: [{ resource, scopeSpans: [{ spans: [span] }] }] }));
      if (status !== 200) console.warn(\`Run Phantom refused a step: \${status}\`);
      return status === 200;
    } catch { off = true; console.warn(\`Run Phantom does not answer at \${ENDPOINT}. This run is not recorded.\`); return false; }
  }
  return {
    /** After each model or tool call. */
    step: (name: string, attributes: Record<string, string | number>, startedAt: number, error?: unknown) =>
      send(hex(8), name, attributes, startedAt, error),
    /** Once, at the end. Until then the run counts as unfinished. True when it arrived. */
    finish: (output: unknown, error?: unknown) => send(rootId, \`invoke_agent \${agent}\`, {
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
await run.step("chat ${EXAMPLE_MODEL}", {
  "gen_ai.operation.name": "chat",
  "gen_ai.request.model": "${EXAMPLE_MODEL}",
  "gen_ai.input.messages": message("user", question),
  "gen_ai.output.messages": message("assistant", answer),
  // The tools your agent may call. Without them, nobody can say that it only claims to have used one.
  "gen_ai.tool.definitions": JSON.stringify([{ type: "function", name: "lookup_order", description: "Look up an order." }]),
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
if (await run.finish(answer)) console.log(\`Sent. See it at \${new URL("/runs", ENDPOINT)}\`);
`;
}

export function pythonSnippet(endpoint?: string): string {
  return `# runphantom.py — standard library only. Python 3.8+.
import json, os, re, secrets, sys, time, urllib.error, urllib.request

ENDPOINT = os.environ.get("${ENDPOINT_VARIABLE}"${endpoint ? `, "${endpoint}"` : ""})${endpoint ? "" : "  # Not set: nothing is sent."}
if not re.match(r"http://(127\\.0\\.0\\.1|localhost|\\[::1\\]|host\\.docker\\.internal)(:\\d+)?/", ENDPOINT or ""):
    ENDPOINT = None  # The variable can also name another service. Your prompts go to this computer only.
# With HTTP_PROXY set, urlopen would hand your prompts to that proxy.
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def text(v):
    """Objects become JSON, because Run Phantom can not read a tool result like "{'ok': False}"."""
    try:
        if isinstance(v, (dict, list, tuple)):
            return json.dumps(v, default=str)
    except Exception:
        pass  # Circular data.
    try:
        return "" if v is None else str(v)
    except Exception:
        return "(not readable)"

def value(v):
    return {"intValue": str(v)} if type(v) is int else {"stringValue": text(v)}

def message(role, content):
    try:
        return json.dumps([{"role": role, "parts": [{"type": "text", "content": content}]}], default=str)
    except Exception:
        return json.dumps([{"role": role, "parts": [{"type": "text", "content": text(content)}]}])

class Run:
    """One run of your agent. All its steps appear in one run."""

    def __init__(self, agent, input):
        self.agent, self.input, self.started_ns = agent, input, time.time_ns()
        self.trace_id, self.root_id = secrets.token_hex(16), secrets.token_hex(8)
        # Set by "runphantom eval exec", which starts your agent once for each test case.
        self.test_run = os.environ.get("RUNPHANTOM_RUN_ID")
        self.off = not ENDPOINT

    def step(self, name, attributes, started_ns, error=None):
        """Call it after each model or tool call."""
        self._send(secrets.token_hex(8), name, attributes, started_ns, error)

    def finish(self, output, error=None):
        """Call it once, at the end. Until then the run counts as unfinished. True when it arrived."""
        return self._send(self.root_id, "invoke_agent " + self.agent, {
            "gen_ai.operation.name": "invoke_agent",
            "gen_ai.agent.name": self.agent,
            "runphantom.event.name": self.agent,
            "gen_ai.input.messages": message("user", self.input),
            "gen_ai.output.messages": message("assistant", output),
        }, self.started_ns, error)

    def _send(self, span_id, name, attributes, started_ns, error):
        if self.off:
            return False
        try:  # A problem with the trace must never stop your agent.
            body = json.dumps(self._body(span_id, name, attributes, started_ns, error)).encode()
        except Exception as problem:
            print(f"Run Phantom could not record a step: {problem}", file=sys.stderr)
            return False
        request = urllib.request.Request(ENDPOINT, data=body, headers={"Content-Type": "application/json"})
        try:
            OPENER.open(request, timeout=2).read()
            return True
        except urllib.error.HTTPError as problem:
            print(f"Run Phantom refused a step: {problem.code}", file=sys.stderr)
        except Exception as problem:  # Not only OSError: another program on the port may not speak HTTP.
            self.off = True
            print(f"Run Phantom does not answer at {ENDPOINT}. This run is not recorded: {problem}", file=sys.stderr)
        return False

    def _body(self, span_id, name, attributes, started_ns, error):
        if self.test_run:
            attributes = {**attributes, "runphantom.event.id": self.test_run}
        span = {
            "traceId": self.trace_id, "spanId": span_id, "name": name, "kind": 1,
            "status": {"code": 2, "message": str(error) or type(error).__name__} if error else {"code": 1},
            "startTimeUnixNano": str(started_ns), "endTimeUnixNano": str(time.time_ns()),
            "attributes": [{"key": k, "value": value(v)} for k, v in attributes.items()],
        }
        if span_id != self.root_id:
            span["parentSpanId"] = self.root_id
        resource = {"attributes": [{"key": "service.name", "value": value(self.agent)}]}
        return {"resourceSpans": [{"resource": resource, "scopeSpans": [{"spans": [span]}]}]}

# Example: one run with one model call. Remove it before you import this file.
question = "Where is order A1002?"
run = Run("my-agent", question)
started = time.time_ns()
answer = "It ships tomorrow."  # your model's reply
run.step("chat ${EXAMPLE_MODEL}", {
    "gen_ai.operation.name": "chat",
    "gen_ai.request.model": "${EXAMPLE_MODEL}",
    "gen_ai.input.messages": message("user", question),
    "gen_ai.output.messages": message("assistant", answer),
    # The tools your agent may call. Without them, nobody can say that it only claims to have used one.
    "gen_ai.tool.definitions": json.dumps([{"type": "function", "name": "lookup_order", "description": "Look up an order."}]),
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
if run.finish(answer):
    print("Sent. See it at " + ENDPOINT.replace("/v1/traces", "/runs"))
`;
}
