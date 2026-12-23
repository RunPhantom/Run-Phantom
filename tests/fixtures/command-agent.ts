/** An agent as a person would write it: input on standard input, one trace, no Run Phantom code. `plan.json` decides how each input goes wrong. */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { holdLifeline } from "../helpers/lifeline";

export interface Step {
  output?: string; exit?: number; trace?: "none" | "twice" | "renamed" | "late" | "unended" | "disguised"; tool?: string; costUsd?: number | null; input?: string; traceId?: string; startedMsAgo?: number;
  ownId?: string; hang?: true; edits?: string; background?: true | "service"; borrows?: true; model?: { name: string; input: number; output: number }; silent?: true;
  /** The only model call ended like this, while the program itself ended well. */
  modelEnds?: "failed" | "length";
}
const hex = (bytes: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");
const text = (values: Record<string, string>) => Object.entries(values).map(([key, stringValue]) => ({ key, value: { stringValue } }));
const nanos = (ms: number) => String(BigInt(ms) * 1_000_000n);

const input = await Bun.stdin.text(), plan = existsSync("plan.json") ? JSON.parse(readFileSync("plan.json", "utf8")) as Record<string, Step | Step[]> : {};
const isLate = !!process.env.LATE_TRACE, earlier = existsSync("calls.log") ? readFileSync("calls.log", "utf8").split("\n").filter(line => line === JSON.stringify(input)).length : 0, before = earlier - (isLate ? 1 : 0);
if (!isLate) appendFileSync("calls.log", JSON.stringify(input) + "\n");
const steps = plan[input] ?? plan["*"] ?? {}, step = Array.isArray(steps) ? steps[Math.min(before, steps.length - 1)] : steps;
const { output = "ok", exit = 0, costUsd = 0.01 } = step;

const resource = (process.env.OTEL_RESOURCE_ATTRIBUTES ?? "").split(",").filter(Boolean).map(item => item.split("=")).map(([key, value]) => ({ key, value: { stringValue: decodeURIComponent(value) } }));
async function send(traceId: string, tools: string[], rootEnded = true, disguised = false) {
  const root = hex(8), began = Date.now() - (step.startedMsAgo ?? 0), own = step.ownId ? { "runphantom.event.id": step.ownId } : {};
  const span = (name: string, spanId: string, attributes: unknown[], parentSpanId?: string, code = 1) => ({ traceId, spanId, parentSpanId, name, kind: 1, status: { code }, startTimeUnixNano: nanos(began), endTimeUnixNano: nanos(Date.now()), attributes });
  const spans = [...(rootEnded ? [span("Agent", root, text({ "runphantom.span.kind": "agent_root", "runphantom.input": step.input ?? input, "runphantom.output": output, ...own }))] : []),
    ...tools.map(tool => span(tool, hex(8), text({ "ai.operationId": "ai.toolCall", "ai.toolCall.name": tool, "ai.toolCall.args": "{}", "ai.toolCall.result": "{}" }), root)),
    ...(step.silent ? [] : [span("chat", hex(8), [...text({ "gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai", "gen_ai.request.model": step.model?.name ?? "unlisted-model",
        "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content: step.input ?? input }] }]), "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: output }], finish_reason: step.modelEnds === "length" ? "length" : "stop" }]) }),
      ...(step.model ? [{ key: "gen_ai.usage.input_tokens", value: { intValue: String(step.model.input) } }, { key: "gen_ai.usage.output_tokens", value: { intValue: String(step.model.output) } }] : []),
      ...(costUsd === null || step.model ? [] : [{ key: "runphantom.cost.usd", value: { doubleValue: costUsd } }])], root, step.modelEnds === "failed" ? 2 : 1)])];
  if (disguised) { spans.reverse(); spans[0].attributes.push(...text({ "runphantom.event.id": "chat-1" })); }
  // A step that names an earlier run in its resource, inside the trace of this one.
  const borrowed = step.borrows ? [{ resource: { attributes: text({ "runphantom.event.id": readFileSync("ids.log", "utf8").split("\n")[0] }) }, scopeSpans: [{ spans: [span("other", hex(8), text({ "runphantom.event.id": "other-1" }), root)] }] }] : [];
  const response = await fetch(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ resourceSpans: [{ resource: { attributes: resource }, scopeSpans: [{ spans }] }, ...borrowed] }) });
  if (!response.ok) throw new Error(`Trace refused: ${response.status} ${await response.text()}`);
}
if (step.edits) { const text = readFileSync(step.edits, "utf8"); writeFileSync(step.edits, `${text}more`); await Bun.sleep(20); writeFileSync(step.edits, text); }
if (isLate) {
  await Bun.sleep(1200);
  await send(hex(16), step.tool ? [step.tool] : []);
  process.exit(0);
}
if (step.background || step.hang) {
  // Each process says itself that it runs, once its end can be noticed.
  const known = existsSync("children.log") ? readFileSync("children.log", "utf8").length : 0;
  writeFileSync("idle.ts", `${holdLifeline(process.env.LIFELINE!, "idle")} (await import("node:fs")).appendFileSync("children.log", process.pid + "\\n"); setInterval(() => {}, 1000);`);
  const child = spawn(process.execPath, ["--no-env-file", "idle.ts"], { stdio: "ignore", detached: process.platform === "win32" || step.background === "service", ...(step.background === "service" ? { env: {} } : {}) });
  child.unref();
  while (!existsSync("children.log") || readFileSync("children.log", "utf8").length === known) await Bun.sleep(10);
}
if (step.hang) { const lifeline = connect(Number(process.env.LIFELINE), "127.0.0.1"); lifeline.on("error", () => {}); await new Promise<void>(done => { lifeline.write("agent", () => { done(); }); }); appendFileSync("children.log", `${process.pid}\n`); await new Promise(() => { setInterval(() => {}, 1000); }); }
if (step.trace === "late") {
  // The command ends first. What it left behind sends the trace.
  const late = spawn(process.execPath, ["--no-env-file", import.meta.path], { stdio: ["pipe", "ignore", "ignore"], detached: process.platform === "win32", env: { ...process.env, LATE_TRACE: "1" } });
  late.stdin.end(input); late.unref();
  await new Promise(resolve => late.stdin.once("finish", resolve));
} else if (step.trace === "disguised") {
  // Only the spans name the run, and the first span of the second trace has a name of its own.
  resource.length = 0; step.ownId = process.env.RUNPHANTOM_RUN_ID;
  await send(hex(16), []); await send(hex(16), ["refund"], true, true);
} else if (step.trace !== "none") {
  await send(step.traceId ?? hex(16), step.tool ? [step.tool] : [], step.trace !== "unended");
  if (step.trace === "twice") await send(hex(16), []);
  if (step.trace === "renamed") { step.ownId = "chat-1"; await send(hex(16), ["refund"]); }
}
appendFileSync("ids.log", `${process.env.RUNPHANTOM_RUN_ID}\n`);
console.log(`agent says ${output}`);
process.exit(exit);
