import http, { type IncomingMessage } from "node:http";
import https from "node:https";

// Global fetch can use HTTP_PROXY even for literal loopback addresses. Open only the pinned
// socket, do not redirect, and keep the cancellation signal attached through the response.
export function postLoopbackJson<T>(url: string, body: string, signal: AbortSignal, read: (response: IncomingMessage) => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const transport = url.startsWith("https:") ? https : http;
    const request = transport.request(url, {
      method: "POST", agent: false, signal, headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, response => { read(response).then(resolve, reject); });
    request.on("error", reject);
    request.end(body);
  });
}
