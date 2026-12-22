import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { createHash } from "node:crypto";
import { getAgentEndpoint, loadAgentsConfig, _internal as agentConfig } from "../agents-config";
import { strictEvidenceJson } from "./evidence-reader/json";
import { readerLimits } from "./evidence-reader/limits";
import { object, fields, parseId, EvaluationError } from "./validation";
import { EXECUTION_LIMITS as L, type DispatchResult, type ExecutionCapabilities } from "./execution-protocol";
import type { EndpointDispatch } from "./executor";

export interface NativeExecutionEndpointPolicy {
  endpointName: string; url: string; revision: string; enabled: boolean; costAccount: string; costMode: "free_local" | "guarded_paid";
  maximumAttemptMicrousd: number; maximumTotalMicrousd: number; maximumOutputTokens: number; maximumIterations: number;
}
export interface NativeExecutionPolicy { version: 1; enabled: boolean; endpoints: NativeExecutionEndpointPolicy[] }
// POSIX mode bits and a non-following open must both be enforceable by the host.
export const nativeExecutionSupported = process.platform !== "win32" && typeof process.getuid === "function" && !!fs.constants.O_NOFOLLOW;
const disabled = (): NativeExecutionPolicy => ({ version: 1, enabled: false, endpoints: [] });
const unavailable: DispatchResult = { status: "unavailable", runId: null, actualCostUsd: null };

export function decodeExecutionJson(bytes: Uint8Array): unknown {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return strictEvidenceJson(text, readerLimits({ maxDepth: 8 }));
  } catch { throw new EvaluationError("Expected valid UTF-8 JSON with unique keys and lossless numbers"); }
}

function finite(value: unknown, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > maximum) throw new EvaluationError("Native execution policy limit is invalid");
  return value;
}

function label(value: unknown): string {
  const id = parseId(value);
  if (!/^[\w.-][\w.:-]*$/.test(id) || ["__proto__", "prototype", "constructor"].includes(id)) throw new EvaluationError("Native execution label is invalid");
  return id;
}

function pinnedUrl(value: unknown): string {
  const normalized = agentConfig.normalizeLoopbackHttpUrl(value);
  if (normalized && !normalized.includes("?") && ["127.0.0.1", "[::1]"].includes(new URL(normalized).hostname)) return normalized;
  throw new EvaluationError("A fixed numeric loopback URL is required");
}

export function parseExecutionPolicy(body: unknown): NativeExecutionPolicy {
  if (body === null) return disabled();
  const input = object(body); fields(input, ["version", "enabled", "endpoints"]);
  if (input.version !== 1 || typeof input.enabled !== "boolean" || !Array.isArray(input.endpoints) || input.endpoints.length > 20) throw new EvaluationError("Native execution policy is invalid");
  const seen = new Set<string>();
  const endpoints = Array.from(input.endpoints, raw => {
    const value = object(raw);
    fields(value, ["endpointName", "url", "revision", "enabled", "costAccount", "costMode", "maximumAttemptMicrousd", "maximumTotalMicrousd", "maximumOutputTokens", "maximumIterations"]);
    const endpointName = label(value.endpointName);
    if (seen.has(endpointName) || typeof value.enabled !== "boolean" || (value.costMode !== "free_local" && value.costMode !== "guarded_paid")) throw new EvaluationError("Native endpoint policy is invalid");
    seen.add(endpointName);
    const endpoint: NativeExecutionEndpointPolicy = {
      endpointName, url: pinnedUrl(value.url), revision: label(value.revision), enabled: value.enabled, costAccount: label(value.costAccount), costMode: value.costMode,
      maximumAttemptMicrousd: finite(value.maximumAttemptMicrousd, 30_000_000), maximumTotalMicrousd: finite(value.maximumTotalMicrousd, 30_000_000),
      maximumOutputTokens: finite(value.maximumOutputTokens, 4096), maximumIterations: finite(value.maximumIterations, 20),
    };
    if (!endpoint.maximumOutputTokens || !endpoint.maximumIterations) throw new EvaluationError("Native endpoint limits must be positive");
    if (endpoint.costMode === "free_local" && (endpoint.maximumAttemptMicrousd !== 0 || endpoint.maximumTotalMicrousd !== 0)) throw new EvaluationError("Free local policy cannot authorize paid work");
    return endpoint;
  });
  return { version: 1, enabled: input.enabled, endpoints };
}

/** Consent covers one reviewed endpoint, so an edit to another entry must not withdraw it. */
function endpointDigest(endpoint: NativeExecutionEndpointPolicy): string {
  return createHash("sha256").update(JSON.stringify([1, endpoint])).digest("hex");
}

/** The owner supplies this path. Requests cannot select another profile or policy. */
export function readExecutionPolicyFile(file: string): { policy: NativeExecutionPolicy } {
  if (!fs.existsSync(file)) return { policy: disabled() };
  const refused = () => new EvaluationError("Native execution policy file is unavailable", 403);
  if (!nativeExecutionSupported) throw refused();
  const uid = process.getuid?.(), directory = path.dirname(file), parent = fs.lstatSync(directory), before = fs.lstatSync(file);
  const trusted = (stat: fs.Stats) => stat.isFile() && stat.nlink === 1 && stat.uid === uid && (stat.mode & 0o077) === 0 &&
    stat.dev === before.dev && stat.ino === before.ino && stat.size === before.size && stat.ctimeMs === before.ctimeMs;
  if (uid === undefined || !parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o022) !== 0 || !trusted(before) || before.size > L.MAX_RESPONSE_BYTES) throw refused();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    if (!trusted(fs.fstatSync(fd))) throw refused();
    const bytes = Buffer.alloc(before.size), count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const after = fs.lstatSync(directory);
    if (count !== before.size || !trusted(fs.fstatSync(fd)) || !trusted(fs.lstatSync(file)) ||
      parent.dev !== after.dev || parent.ino !== after.ino || parent.mode !== after.mode || parent.uid !== after.uid) throw refused();
    return { policy: parseExecutionPolicy(decodeExecutionJson(bytes)) };
  } finally { fs.closeSync(fd); }
}

export function nativeExecutionPolicy() {
  return readExecutionPolicyFile(path.join(os.homedir(), ".runphantom", "dataset-execution-policy.json"));
}

export function executionCapabilities(): Omit<ExecutionCapabilities, "retained"> {
  const off = (reason: string) => ({ enabled: false, reason, endpoints: [] });
  if (!nativeExecutionSupported) return off("This host cannot verify the native policy file owner and permissions.");
  try {
    const { policy } = nativeExecutionPolicy();
    if (!policy.enabled) return off("Dataset execution is disabled by the local policy.");
    const registered = loadAgentsConfig();
    const endpoints = policy.endpoints.filter(item => item.enabled).map(item => {
      const reason = item.costMode !== "free_local" ? "Paid endpoints are unsupported." :
        agentConfig.normalizeLoopbackHttpUrl(registered[item.endpointName]?.url) !== item.url ? "The registration does not match the local policy." : "";
      return { name: item.endpointName, available: !reason, reason, maximumAttemptCostUsd: 0, policyDigest: endpointDigest(item) };
    });
    const enabled = endpoints.some(item => item.available);
    return { enabled, reason: enabled ? "" : "No free local endpoint matches the local policy.", endpoints };
  } catch { return off("Check the local policy file, owner and permissions."); }
}

async function* webResponseChunks(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Only transport status is trusted. Discard returned identities, costs and error details. */
export async function readExecutionResponse(response: Response | IncomingMessage): Promise<DispatchResult> {
  const web = response instanceof Response;
  const status = web ? response.status : response.statusCode ?? 0;
  const length = Number(web ? response.headers.get("content-length") : response.headers["content-length"]);
  const stream = web ? response.body && webResponseChunks(response.body) : response;
  const ok = status >= 200 && status < 300;
  if (!ok || !stream || length > L.MAX_RESPONSE_BYTES) {
    if (web) await response.body?.cancel().catch(() => {});
    else response.destroy();
    return { ...unavailable, status: ok ? "unavailable" : "failed" };
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.byteLength;
      if (size > L.MAX_RESPONSE_BYTES) return { ...unavailable };
      chunks.push(chunk);
    }
    const body = object(decodeExecutionJson(Buffer.concat(chunks, size)));
    const failed = body.error || body.ok === false || ["error", "failed", "cancelled", "canceled"].includes(String(body.status).toLowerCase());
    return { ...unavailable, status: failed ? "failed" : "transport_success" };
  } catch { return { ...unavailable }; }
}

// Global fetch can use HTTP_PROXY even for literal loopback addresses. Open only the pinned
// socket, do not redirect, and keep the cancellation signal attached through the response.
function postLocal(url: string, body: string, signal: AbortSignal): Promise<DispatchResult> {
  return new Promise((resolve, reject) => {
    const transport = url.startsWith("https:") ? https : http;
    const request = transport.request(url, {
      method: "POST", agent: false, signal, headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, response => { readExecutionResponse(response).then(resolve, reject); });
    request.on("error", reject);
    request.end(body);
  });
}

export interface RegisteredDispatcher {
  dispatch: EndpointDispatch;
  /** Why the operator no longer permits a request, or null. Check it before recording a dispatch. */
  refusal: () => string | null;
  policy: NativeExecutionEndpointPolicy;
  policyDigest: string;
}

/** Production resolution neither discovers nor launches commands. */
export function registeredExecutionDispatcher(endpointName: string, executionId: string): RegisteredDispatcher {
  parseId(executionId);
  const selected = () => {
    const { policy } = nativeExecutionPolicy(), endpoint = policy.endpoints.find(item => item.endpointName === endpointName);
    return policy.enabled && endpoint?.enabled ? endpoint : null;
  };
  const registered = () => agentConfig.normalizeLoopbackHttpUrl(getAgentEndpoint(endpointName)?.url);
  const policy = selected();
  if (!policy || registered() !== policy.url) throw new EvaluationError("Registered execution endpoint is unavailable", 409);
  if (policy.costMode !== "free_local") throw new EvaluationError("Paid endpoint budget enforcement is unavailable", 409);
  const policyDigest = endpointDigest(policy);
  const refusal = () => {
    try {
      const current = selected();
      if (!current || endpointDigest(current) !== policyDigest) return "The local policy changed before this request was sent";
      return registered() === policy.url ? null : "The endpoint registration changed before this request was sent";
    } catch { return "The local policy could not be verified before this request was sent"; }
  };
  const dispatch: EndpointDispatch = async (request, item, attempt, signal) => {
    const notSent = signal.aborted || request.endpointName !== endpointName ? "Stopped before this request was sent" : refusal();
    if (notSent !== null) return { ...unavailable, notSent };
    return postLocal(policy.url, JSON.stringify({
      replayRunId: attempt.id, executionId, caseId: item.case.id, userMessage: item.case.input,
      messages: [{ role: "user", content: item.case.input }], context: {}, datasetExecution: {
        version: 1, caseId: item.case.id, attemptId: attempt.id, attemptIndex: attempt.index,
        maximumOutputTokens: policy.maximumOutputTokens, maximumIterations: policy.maximumIterations, maximumCostMicrousd: 0,
      },
    }), signal);
  };
  return { dispatch, refusal, policy: { ...policy }, policyDigest };
}
