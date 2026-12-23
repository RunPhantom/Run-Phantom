import { afterEach, expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import { request as httpRequest, type Server } from "node:http";
import express from "express";
import { createEvaluationExtensions } from "../src/evaluations/extensions";
import type { EvaluationExtension, ExtensionContext } from "../src/evaluations/extensions/types";
import { EvaluationError } from "../src/evaluations/validation";

let server: Server | undefined;
afterEach(async () => { server?.closeAllConnections(); await new Promise(resolve => server ? server.close(resolve) : resolve(null)); server = undefined; });
let generation = Symbol();
const context = { authority: { capture: () => generation, assertCurrent(value: symbol) { if (value !== generation) throw new EvaluationError("The workspace was cleared", 409); } } } as unknown as ExtensionContext;
const create = (...lanes: EvaluationExtension[]) => createEvaluationExtensions(context, lanes.map(lane => () => lane));

async function serve(lane: EvaluationExtension) {
  const app = express();
  create(lane).mountGuarded((path, router) => app.use(path, router));
  app.use((_req, res) => { res.status(418).end("next"); });
  server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  const { port } = server.address() as { port: number };
  return (path: string, { method = "GET", body = "", headers = {} }: { method?: string; body?: string; headers?: Record<string, string> } = {}) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path, method, headers: { ...(method === "POST" ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)) } : {}), ...headers } }, response => {
      let text = ""; response.on("data", chunk => { text += chunk; }); response.on("end", () => resolve({ status: response.statusCode!, body: text }));
    });
    request.on("error", reject); request.end(body);
  });
}

test("a guarded route has the same protection as dataset execution, with its own body limit", async () => {
  let calls = 0;
  const send = await serve({ mountGuarded(mount) {
    mount("/batches", 100, ({ router, route, body }) => {
      router.get("/:id", route(req => ({ id: req.params.id })));
      router.post("/", route(req => { const value = body(req); calls++; return value; }, 202));
      router.post("/fail", route(async () => { throw new EvaluationError("Refused", 409); }));
      router.post("/crash", route(() => { throw new Error("a private detail"); }));
    });
  } });
  expect(await send("/api/evaluations/batches", { method: "POST", body: '{"a":1}' })).toEqual({ status: 202, body: '{"a":1}' });
  expect(await send("/api/evaluations/batches/one")).toEqual({ status: 200, body: '{"id":"one"}' });
  expect(await send("/api/evaluations/batches/fail", { method: "POST", body: "{}" })).toEqual({ status: 409, body: '{"error":"Refused"}' });
  const crash = await send("/api/evaluations/batches/crash", { method: "POST", body: "{}" });
  expect(crash.status).toBe(500); expect(crash.body).not.toContain("private");
  expect(calls).toBe(1);
  const refused: Array<[number, Parameters<typeof send>[1], string?]> = [
    [413, { method: "POST", body: JSON.stringify({ a: "x".repeat(100) }) }],
    [415, { method: "POST", body: "{}", headers: { "Content-Type": "text/plain" } }],
    [415, { method: "POST", body: "{}", headers: { "Content-Encoding": "gzip" } }],
    [403, { method: "POST", body: "{}", headers: { Host: "attacker.example" } }],
    [400, { method: "POST", body: '{"a":1,"a":2}' }], [400, { method: "POST", body: "" }],
    [400, { method: "POST", body: "{}" }, "?force=1"], [400, { method: "DELETE" }], [400, {}, "/%6fne"], [404, {}, "/one/two"],
  ];
  for (const [status, options, suffix = ""] of refused) expect((await send("/api/evaluations/batches" + suffix, options)).status, JSON.stringify([options, suffix])).toBe(status);
  expect(calls).toBe(1);
});
test("a clear during the work refuses the answer", async () => {
  const send = await serve({ mountGuarded(mount) { mount("/batches", 100, ({ router, route }) => { router.get("/", route(async () => { generation = Symbol(); return { stale: true }; })); }); } });
  const reply = await send("/api/evaluations/batches");
  expect(reply.status).toBe(409); expect(reply.body).not.toContain("stale");
});
test("one failing lane never stops ingest or the other lanes", () => {
  const seen: string[][] = [], error = spyOn(console, "error").mockImplementation(() => {});
  try {
    const extensions = create({ runsUpdated() { throw new Error("Broken"); } }, {}, { runsUpdated: ids => { seen.push([...ids]); } });
    extensions.runsUpdated(["a", "b"]); extensions.runsUpdated([]);
    expect(seen).toEqual([["a", "b"]]);
    expect(error).toHaveBeenCalledTimes(1);
  } finally { error.mockRestore(); }
});
test("a clear and a close wait for every lane, even when one fails", async () => {
  for (const step of ["beginClear", "close"] as const) {
    let done = false;
    const extensions = create({ [step]() { throw new Error("Broken"); } }, { [step]: async () => { await Bun.sleep(20); done = true; } });
    expect(await extensions[step]().then(() => "resolved", (error: Error) => error.message)).toContain("Broken");
    expect(done).toBe(true);
  }
});
