import { afterEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { reviewQueuesApi } from "../app/src/components/review-queues/client";

const nativeFetch = globalThis.fetch;
let server: Server | undefined;
afterEach(() => { globalThis.fetch = nativeFetch; server?.closeAllConnections(); server?.close(); server = undefined; });

const MIB = 1024 * 1024;
const queue = { id: "q", name: "Réview ✓" };
const failure = () => reviewQueuesApi.queues().then(() => null, (error: unknown) => error);
const respond = (response: Response) => { globalThis.fetch = (async () => response) as unknown as typeof fetch; };

function observed(chunks: Uint8Array[], headers: Record<string, string>) {
  const seen = { pulled: 0, cancelled: false, readers: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { const chunk = chunks[seen.pulled]; if (chunk) { seen.pulled++; controller.enqueue(chunk); } else controller.close(); },
    cancel() { seen.cancelled = true; },
  }, { highWaterMark: 0 });
  const response = new Response(body, { headers });
  const getReader = body.getReader.bind(body);
  Object.defineProperty(response, "body", { value: body });
  body.getReader = ((...args: []) => { seen.readers++; return getReader(...args); }) as typeof body.getReader;
  return { response, seen };
}

// Chromium reports a fully delivered response as net::ERR_ABORTED when page code
// drains it through a stream reader, so a declared length must avoid that path.
test("a response with a declared length is read without a page stream reader", async () => {
  const bytes = new TextEncoder().encode(JSON.stringify([queue]));
  const response = new Response(bytes, { headers: { "Content-Length": String(bytes.byteLength) } });
  const body = response.body!;
  let readers = 0;
  const getReader = body.getReader.bind(body);
  body.getReader = ((...args: []) => { readers++; return getReader(...args); }) as typeof body.getReader;
  Object.defineProperty(response, "body", { value: body });
  respond(response);
  expect(await reviewQueuesApi.queues()).toEqual([queue] as never);
  expect(readers).toBe(0);
});

test("a declared length over the limit is refused before any of the body is read", async () => {
  const { response, seen } = observed([new Uint8Array(16)], { "Content-Length": String(MIB + 1) });
  respond(response);
  expect(await failure()).toMatchObject({ status: 502, code: "invalid_response", message: "Review response exceeds its byte limit" });
  expect(seen).toEqual({ pulled: 0, cancelled: true, readers: 0 });
});

const unreliable: Array<[string, Record<string, string>]> = [
  ["no declared length", {}],
  ["a malformed length", { "Content-Length": "2, 2" }],
  ["a compressed body", { "Content-Length": "2", "Content-Encoding": "gzip" }],
];
for (const [label, headers] of unreliable) {
  test(`the byte limit still stops a response with ${label} part way through`, async () => {
    const { response, seen } = observed(Array.from({ length: 8 }, () => new Uint8Array(MIB / 2).fill(32)), headers);
    respond(response);
    expect(await failure()).toMatchObject({ status: 502, code: "invalid_response" });
    expect(seen).toEqual({ pulled: 3, cancelled: true, readers: 1 });
  });
}

test("a response cut off before its declared length is an error, never a queue list", async () => {
  server = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json", "Content-Length": "100" });
    response.write("[]", () => response.socket!.destroy());
  });
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  globalThis.fetch = ((_url: string, init?: RequestInit) => nativeFetch(`http://127.0.0.1:${port}/`, init)) as unknown as typeof fetch;
  expect(await failure()).toBeInstanceOf(Error);
});
