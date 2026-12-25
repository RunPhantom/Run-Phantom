import os from "node:os";
import path from "node:path";
import { _internal as agentConfig } from "../agents-config";
import { postLoopbackJson } from "../loopback-http";
import { ownerFilesSupported, readOwnerFile } from "../owner-file";
import { strictEvidenceJson } from "./evidence-reader/json";
import { readerLimits } from "./evidence-reader/limits";
import { EVALUATION_LIMITS as L, type LocalJudgeStatus } from "./protocol";
import { boundedText, EvaluationError, fields, number, object } from "./validation-primitives";

export interface LocalJudgeConfig { url: string; model: string; maximumOutputTokens: number }
export interface LocalJudge { status: LocalJudgeStatus; config: LocalJudgeConfig | null }
const MAX_FILE_BYTES = 4096, MAX_OUTPUT_TOKENS = 8192;
const limits = readerLimits({ maxDepth: 12 });
const refused = () => new EvaluationError("The local judge file must be a normal file that only you can read, in a folder that only you can change", 403);

/** The owner writes this file. No request can choose another path or address. */
export const localJudgeFile = () => path.join(os.homedir(), ".runphantom", "local-judge.json");

function parseConfig(bytes: Buffer): LocalJudgeConfig | null {
  let value: unknown;
  try { value = strictEvidenceJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes), limits); }
  catch { throw new EvaluationError("The local judge file is not valid JSON"); }
  const file = object(value, "Local judge file"); fields(file, ["version", "enabled", "url", "model", "maximumOutputTokens"], "Local judge file");
  if (file.version !== 1 || typeof file.enabled !== "boolean") throw new EvaluationError("The local judge file needs version 1, and enabled must be true or false");
  // A name such as localhost can be pointed somewhere else, so only the address itself is accepted.
  const url = agentConfig.normalizeLoopbackHttpUrl(file.url);
  if (!url || url.includes("?") || !["127.0.0.1", "[::1]"].includes(new URL(url).hostname)) throw new EvaluationError("The local judge address must start with http://127.0.0.1 or http://[::1]");
  const maximumOutputTokens = number(file.maximumOutputTokens, "maximumOutputTokens", true);
  if (maximumOutputTokens < 1 || maximumOutputTokens > MAX_OUTPUT_TOKENS) throw new EvaluationError(`maximumOutputTokens must be from 1 to ${MAX_OUTPUT_TOKENS}`);
  const config = { url, model: boundedText(file.model, "local judge model"), maximumOutputTokens };
  return file.enabled ? config : null;
}

/** Reads the file again for every call, so a change takes effect at once. */
export function readLocalJudge(file = localJudgeFile()): LocalJudge {
  const off = (reason: string): LocalJudge => ({ status: { available: false, reason, model: null }, config: null });
  if (!ownerFilesSupported) return off("A local judge is not available on this system, because the owner of its file cannot be checked");
  try {
    const bytes = readOwnerFile(file, MAX_FILE_BYTES, refused);
    if (bytes === null) return off("No local judge is set up");
    const config = parseConfig(bytes);
    return config ? { status: { available: true, reason: "", model: config.model }, config } : off("The local judge is turned off in its file");
  } catch (cause) { return off(cause instanceof EvaluationError ? cause.message : refused().message); }
}

export const NOTHING_ANSWERS = "Nothing answers at the local judge address";
/** No key is sent and no redirect is followed. */
export function callLocalJudge(config: LocalJudgeConfig, body: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  return postLoopbackJson(config.url, JSON.stringify(body), signal, async response => {
    if (response.statusCode !== 200) { response.destroy(); throw new EvaluationError(`The local judge answered with HTTP ${response.statusCode}`); }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > L.MAX_JUDGE_RESPONSE_BYTES) { response.destroy(); throw new EvaluationError("The local judge answer is too large"); }
      chunks.push(chunk);
    }
    try { return strictEvidenceJson(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)), limits); }
    catch { throw new EvaluationError("The local judge did not answer in the OpenAI chat format"); }
  }).catch((cause: unknown) => {
    throw (cause as { code?: unknown } | null)?.code === "ECONNREFUSED" ? new EvaluationError(NOTHING_ANSWERS) : cause;
  });
}
