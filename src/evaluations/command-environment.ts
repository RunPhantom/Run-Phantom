import { readdirSync, readFileSync } from "node:fs";
import { RESOURCE_RUN_ID } from "./command-run-protocol";

type Environment = Record<string, string | undefined>;
export const RUN_ID_VARIABLE = "RUNPHANTOM_RUN_ID";

/**
 * Settings that would send the trace elsewhere, drop part of it or attach it to another trace. The person's own shell or
 * CI may have any of them set for normal use, and each one would leave a case without evidence of its own.
 */
const REMOVED = ["TRACEPARENT", "TRACESTATE", "OTEL_SDK_DISABLED", "OTEL_TRACES_EXPORTER", "OTEL_TRACES_SAMPLER", "OTEL_TRACES_SAMPLER_ARG",
  "OTEL_CONFIG_FILE", "OTEL_EXPERIMENTAL_CONFIG_FILE", "OTEL_NODE_RESOURCE_DETECTORS",
  "OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT", "OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT", "OTEL_ATTRIBUTE_COUNT_LIMIT", "OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT", "OTEL_SPAN_EVENT_COUNT_LIMIT", "OTEL_EVENT_ATTRIBUTE_COUNT_LIMIT", "OTEL_SPAN_LINK_COUNT_LIMIT"];

/** The environment for a program that sends its traces here. Without `runId` it serves many runs and names each one itself. Everything it does not mention is passed on unchanged. */
export function commandEnvironment(host: Environment, { origin, runId }: { origin: string; runId?: string }, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(host)) if (value !== undefined) env[name] = value;
  // Windows treats PATH and Path as one variable, so a second spelling would leave it to chance which one is read.
  const same = (left: string, right: string) => platform === "win32" ? left.toUpperCase() === right.toUpperCase() : left === right;
  const take = (name: string) => { let value: string | undefined; for (const key of Object.keys(env)) if (same(key, name)) { value = env[key]; delete env[key]; } return value; };
  const set = (name: string, value: string) => { take(name); env[name] = value; };
  for (const name of REMOVED) take(name);

  const resource = (take("OTEL_RESOURCE_ATTRIBUTES") ?? "").split(",").map(item => item.trim()).filter(item => item && item.split("=")[0].trim() !== RESOURCE_RUN_ID);
  take(RUN_ID_VARIABLE);
  if (runId !== undefined) { resource.push(`${RESOURCE_RUN_ID}=${runId}`); env[RUN_ID_VARIABLE] = runId; }
  if (resource.length) env.OTEL_RESOURCE_ATTRIBUTES = resource.join(",");
  set("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", `${origin}/v1/traces`);
  // Some SDKs send gRPC unless told otherwise, and the daemon reads only HTTP.
  set("OTEL_EXPORTER_OTLP_TRACES_PROTOCOL", "http/protobuf");
  // A trace for this machine must not go through a proxy on the way.
  // Without [::1], because Python's httpx refuses to start when it reads that form.
  const direct = ["127.0.0.1", "localhost", "::1"], spellings = platform === "win32" ? ["NO_PROXY"] : ["NO_PROXY", "no_proxy"];
  const listed = spellings.flatMap(name => (take(name) ?? "").split(",")).map(item => item.trim()).filter(Boolean);
  for (const name of spellings) env[name] = listed.includes("*") ? "*" : [...new Set([...listed, ...direct])].join(",");
  return env;
}

/** Bun reads .env files of the working folder into this process, changed by its own rules. The command must see what the shell gave. */
export function shellEnvironment(cwd: string): Environment {
  if (!readdirSync(cwd).some(name => /^\.env(?:\.|$)/.test(name))) return process.env;
  if (process.platform === "linux") {
    return Object.fromEntries(readFileSync("/proc/self/environ", "utf8").split("\0").filter(Boolean).map(item => { const at = item.indexOf("=", 1); return [item.slice(0, at), item.slice(at + 1)]; }));
  }
  const read = nativeEnvironment();
  return Object.fromEntries(Object.keys(process.env).map(name => [name, read(name)]));
}
/** What the system itself holds for this process, which Bun does not write to. */
function nativeEnvironment(): (name: string) => string | undefined {
  // Loaded here because the module does not exist outside Bun, and most runs never need it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { CString, dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
  if (process.platform !== "win32") {
    const { symbols } = dlopen("libSystem.B.dylib", { getenv: { args: [FFIType.ptr], returns: FFIType.ptr } });
    return name => { const value = symbols.getenv(ptr(Buffer.from(`${name}\0`))); return value ? new CString(value).toString() : undefined; };
  }
  const { symbols } = dlopen("kernel32.dll", { GetEnvironmentVariableW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.u32 }, });
  const buffer = Buffer.alloc(2 * 32_768);
  return name => {
    const length = symbols.GetEnvironmentVariableW(ptr(Buffer.from(`${name}\0`, "utf16le")), ptr(buffer), buffer.length / 2);
    // An empty value and a missing one both have no length. A missing one is what matters here, and an empty one means the same to most programs.
    return length ? buffer.toString("utf16le", 0, length * 2) : undefined;
  };
}
