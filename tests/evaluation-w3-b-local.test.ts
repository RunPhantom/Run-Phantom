import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { evaluateRubric } from "../src/evaluations/judge";
import { callCounter, consentedJudge } from "../src/evaluations/judge-consent";
import { localJudgeFile, readLocalJudge } from "../src/evaluations/judge-local";
import { probeLocalJudge } from "../src/evaluations/judge-probe";
import type { SpendLedger } from "../src/evaluations/spend";
import { ownerFilesSupported } from "../src/owner-file";
import { applyMigrations } from "./helpers/migrated-database";
import { answers, INPUT, rule, snapshot, type Met } from "./helpers/evaluation-w3-b";

let home: string, server: Server, url: string, requests: Array<{ headers: http.IncomingHttpHeaders; body: any }>, handle: (body: any, response: ServerResponse) => void, spy: { mockRestore(): void };
const content = (...met: Met[]) => JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ requirements: answers(...met) }) }, finish_reason: "stop" }] });
const local = rule({ provider: "local", model: "llama3.3" });
// The owner and access of a file cannot be checked on Windows, so there the last test is the whole behaviour.
const ownerTest = test.skipIf(!ownerFilesSupported);
beforeEach(async () => {
  home = mkdtempSync(path.join(realpathSync(os.tmpdir()), "rp-w3-b-local-")); spy = spyOn(os, "homedir").mockReturnValue(home); mkdirSync(path.dirname(localJudgeFile()), { mode: 0o700 });
  requests = []; handle = (_body, response) => { response.end(content("yes", "yes")); };
  server = http.createServer((request: IncomingMessage, response) => { let text = ""; request.on("data", chunk => { text += chunk; }); request.on("end", () => { requests.push({ headers: request.headers, body: JSON.parse(text) }); handle(requests.at(-1)!.body, response); }); });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/chat/completions`;
});
afterEach(async () => { spy.mockRestore(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); rmSync(home, { recursive: true, force: true }); });
const write = (changes: object = {}, mode = 0o600) => { writeFileSync(localJudgeFile(), JSON.stringify({ version: 1, enabled: true, url, model: "llama3.3", maximumOutputTokens: 700, ...changes }), { mode }); chmodSync(localJudgeFile(), mode); };
const ask = (changes = {}) => evaluateRubric({ ...local, ...changes }, snapshot(), INPUT);

ownerTest("a local judge answers the same question, with no key and no price", async () => {
  write(); const result = await ask();
  expect(result).toMatchObject({ status: "pass", evaluatorVersion: "rubric:3", score: 1 }); expect(result.usage).toBeUndefined(); expect(result.judgeKey).toBeUndefined();
  expect(requests[0].headers.authorization).toBeUndefined(); expect(requests[0].body).toMatchObject({ model: "llama3.3", max_tokens: 700, temperature: 0, response_format: { type: "json_schema" } });
  const database = applyMigrations(new Database(":memory:")), spend = { reserve() { throw new Error("Never priced"); } } as unknown as SpendLedger, judge = consentedJudge({ spend, consent: { maxCalls: 1, maxCostUsd: 0 }, operationId: "a", purpose: "judge", calls: callCounter(database) });
  expect((await judge(local, snapshot(), INPUT)).status).toBe("pass"); expect((await judge(local, snapshot(), INPUT)).reason).toBe("Call limit reached before this check"); expect(requests).toHaveLength(2); database.close();
});
ownerTest("a judge that breaks off, or wraps its JSON in other text, says which of the two it was", async () => {
  write();
  const said = (text: string) => JSON.stringify({ choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }] }), good = JSON.stringify({ requirements: answers("yes", "yes") });
  for (const text of [`\`\`\`json\n${good}\n\`\`\``, `Here it is: ${good}`, ""]) { handle = (_body, response) => { response.end(said(text)); }; expect(await ask()).toMatchObject({ status: "inconclusive", reason: "The model judge's answer was cut off or was not plain JSON, without other text around it" }); }
  handle = (_body, response) => { response.end("<html>Welcome</html>"); };
  expect(await ask()).toMatchObject({ status: "inconclusive", reason: "The local judge did not answer in the OpenAI chat format" });
  handle = (_body, response) => { response.destroy(); };
  expect(await ask()).toMatchObject({ status: "inconclusive", reason: "The connection to the model judge failed before its answer was complete" });
});
ownerTest("no file, or one that is turned off, means no local judge", async () => {
  expect(readLocalJudge().status).toEqual({ available: false, reason: "No local judge is set up", model: null });
  write({ enabled: false }); expect(readLocalJudge().config).toBeNull(); expect((await ask()).status).toBe("inconclusive"); expect(requests).toHaveLength(0);
});
ownerTest("a file that someone else could read or change is refused", async () => {
  for (const mode of [0o644, 0o640, 0o602]) { write({}, mode); expect(readLocalJudge().status.reason).toContain("only you can read"); expect((await ask()).status).toBe("inconclusive"); }
  write(); chmodSync(path.dirname(localJudgeFile()), 0o777); expect(readLocalJudge().config).toBeNull(); chmodSync(path.dirname(localJudgeFile()), 0o700); expect(readLocalJudge().config).not.toBeNull();
  const real = path.join(home, "real.json"); renameSync(localJudgeFile(), real); symlinkSync(real, localJudgeFile()); expect(readLocalJudge().config).toBeNull();
  rmSync(localJudgeFile()); linkSync(real, localJudgeFile()); expect(readLocalJudge().config).toBeNull(); expect(requests).toHaveLength(0);
});
test.each<[string, object]>([["a hostname", { url: "http://localhost:11434/v1" }], ["another machine", { url: "http://192.168.1.5/v1" }], ["a name that looks local", { url: "http://127.0.0.1.example.com/v1" }], ["a login", { url: "http://me:pw@127.0.0.1/v1" }], ["a query", { url: "http://127.0.0.1/v1?a=1" }],
  ["an unknown field", { key: "x" }], ["another version", { version: 2 }], ["no output", { maximumOutputTokens: 0 }], ["too much output", { maximumOutputTokens: 100_000 }], ["no model", { model: "" }]])("%s is refused", (_name, changes) => {
  write(changes); const { status, config } = readLocalJudge(); expect(config).toBeNull(); expect(status.reason).not.toBe("");
});
ownerTest("a redirect is not followed, and a broken answer decides nothing", async () => {
  write(); let elsewhere = 0; const other = http.createServer((_request, response) => { elsewhere++; response.end(content("yes", "yes")); }); other.listen(0, "127.0.0.1"); await once(other, "listening");
  try {
    handle = (_body, response) => { response.writeHead(307, { Location: `http://127.0.0.1:${(other.address() as { port: number }).port}/` }); response.end(); };
    expect(await ask()).toMatchObject({ status: "inconclusive", reason: "The local judge answered with HTTP 307" }); expect(elsewhere).toBe(0);
  } finally { await new Promise(resolve => other.close(resolve)); }
  for (const text of ["not json", content("yes"), "x".repeat(70_000)]) { handle = (_body, response) => { response.end(text); }; expect(await ask()).toMatchObject({ status: "inconclusive", sent: true }); }
});
ownerTest("a request that found nothing at the address was not sent", async () => {
  const closed = http.createServer(); closed.listen(0, "127.0.0.1"); await once(closed, "listening"); const { port } = closed.address() as { port: number }; await new Promise(resolve => closed.close(resolve));
  write({ url: `http://127.0.0.1:${port}/v1` }); const result = await ask();
  expect(result).toMatchObject({ status: "inconclusive", reason: "Nothing answers at the local judge address" }); expect(result.sent).toBeUndefined();
});
ownerTest("another model in the file is said, not used", async () => {
  write({ model: "other" }); const result = await ask(); expect(result.status).toBe("inconclusive"); expect(result.reason).toContain("different model"); expect(result.sent).toBeUndefined(); expect(requests).toHaveLength(0);
});
ownerTest("the examples show a judge that always says yes as wrong twice", async () => {
  expect(await probeLocalJudge(new AbortController().signal).then(() => "", (error: Error) => error.message)).toBe("No local judge is set up"); write();
  handle = (_body, response) => { response.end(content("yes")); };
  expect(await probeLocalJudge(new AbortController().signal)).toMatchObject({ correct: 1, total: 3 }); expect(requests).toHaveLength(3); expect(JSON.stringify(requests)).toContain("bk_204");
  handle = (body, response) => { const { steps } = JSON.parse(body.messages[1].content), change = steps[2]; response.end(content(change.result.ok && change.arguments.bookingId === "bk_204" ? "yes" : "no")); };
  expect((await probeLocalJudge(new AbortController().signal)).correct).toBe(3);
});
test.skipIf(ownerFilesSupported)("without a way to check the owner of the file there is no local judge", async () => {
  write(); expect(readLocalJudge()).toMatchObject({ status: { available: false, model: null }, config: null }); expect(readLocalJudge().status.reason).toContain("not available on this system");
  expect((await ask()).status).toBe("inconclusive"); expect(requests).toHaveLength(0);
});
