import type { Page, Request, Route, TestInfo } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "./fixtures";
import { captureTrace } from "../../tests/fixtures/capture-visibility";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

type DetailObservation = { url: string; aborted: boolean; abortStack?: string; failure?: string };
type RefreshWindow = Window & {
  detailObservations: DetailObservation[];
  daemonSockets: Array<{ open(): void; disconnect(): void; emit(data: unknown): void }>;
};

// Same controlled handshake boundary as connection-readiness.spec.ts; HTTP and
// captured data use the actual daemon, and other WebSockets stay native.
async function observeRefresh(page: Page) {
  // A correction build may be isolated from previously frozen app/dist bytes.
  // Only the real built UI files are served here; daemon/API traffic is untouched.
  const ui = process.env.F49_SOURCE_UI_DIR;
  if (ui) await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return route.fallback();
    const pathname = url.pathname;
    if (["/api/", "/v1/", "/verification/"].some(prefix => pathname.startsWith(prefix))) return route.fallback();
    const candidate = path.resolve(ui, "." + pathname);
    const inside = candidate.startsWith(path.resolve(ui) + path.sep);
    const file = inside && path.extname(candidate) && existsSync(candidate) ? candidate : path.join(ui, "index.html");
    const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff": "font/woff", ".woff2": "font/woff2" };
    return route.fulfill({ body: readFileSync(file), contentType: types[path.extname(file)] ?? "application/octet-stream" });
  });
  await page.addInitScript(() => {
    const target = window as unknown as RefreshWindow;
    const nativeFetch = window.fetch.bind(window);
    target.detailObservations = [];
    window.fetch = function (input, init) {
      const url = input instanceof Request ? input.url : String(input);
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const observation: DetailObservation = { url, aborted: false };
      if (url.includes("/api/runs/detail/")) {
        target.detailObservations.push(observation);
        signal?.addEventListener("abort", () => {
          observation.aborted = true;
          observation.abortStack = new Error("original detail signal aborted").stack;
        }, { once: true });
      }
      const response = nativeFetch(input, init);
      // Observe the original promise without replacing its response or failure.
      void response.catch(error => { observation.failure = String(error); });
      return response;
    };
    const NativeWebSocket = window.WebSocket;
    const sockets: RefreshWindow["daemonSockets"] = [];
    target.daemonSockets = sockets;
    window.WebSocket = new Proxy(NativeWebSocket, {
      construct(native, args: ConstructorParameters<typeof WebSocket>) {
        const url = new URL(String(args[0]), location.href);
        if (url.host !== location.host || url.pathname !== "/ws") return Reflect.construct(native, args);
        class DaemonSocket extends EventTarget {
          readyState: number = NativeWebSocket.CONNECTING;
          onopen: ((event: Event) => void) | null = null;
          onclose: ((event: Event) => void) | null = null;
          onerror: ((event: Event) => void) | null = null;
          onmessage: ((event: MessageEvent) => void) | null = null;
          send() {}
          open() { this.readyState = NativeWebSocket.OPEN; this.onopen?.(new Event("open")); }
          disconnect() { this.close(); }
          close() { this.readyState = NativeWebSocket.CLOSED; this.onclose?.(new Event("close")); }
          emit(data: unknown) { this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) })); }
        }
        const socket = new DaemonSocket(); sockets.push(socket); return socket;
      },
    });
  });
}

async function socketAction(page: Page, index: number, action: "open" | "disconnect", data?: unknown) {
  await expect.poll(() => page.evaluate(() => (window as unknown as RefreshWindow).daemonSockets.length)).toBeGreaterThan(index);
  await page.evaluate(({ index, action, data }) => {
    const socket = (window as unknown as RefreshWindow).daemonSockets[index]!;
    if (data) socket.emit(data); else socket[action]();
  }, { index, action, data });
}

function trace(index: number, output: string) {
  const captured = captureTrace(index);
  const attribute = captured.llm.attributes.find(item => item.key === "ai.response.text")!;
  attribute.value = { stringValue: output };
  return captured;
}

async function attachObservations(page: Page, info: TestInfo, failed: unknown[], extra: unknown) {
  await info.attach("original-detail-transport-observations", {
    body: JSON.stringify({ failed, extra, signals: await page.evaluate(() => (window as unknown as RefreshWindow).detailObservations) }, null, 2),
    contentType: "application/json",
  });
}

test("first handshake queues one fresh snapshot without cancelling the held initial HTTP response", async ({ page, request, runPhantom }, info) => {
  await observeRefresh(page);
  const original = trace(3191, "Before handshake captured answer");
  const updated = trace(3191, "Committed before handshake captured answer");
  expect((await request.post(runPhantom.url + "/v1/traces", { data: original.body })).status()).toBe(200);
  const held = gate(), release = gate();
  const failed: Array<{ url: string; error: string | undefined }> = [];
  page.on("requestfailed", request => failed.push({ url: request.url(), error: request.failure()?.errorText }));
  let requests = 0, active = 0, maximumActive = 0;
  await page.route(`**/api/runs/detail/${original.id}`, async route => {
    const number = ++requests;
    maximumActive = Math.max(maximumActive, ++active);
    try {
      const response = await route.fetch();
      if (number === 1) { held.release(); await release.promise; }
      await route.fulfill({ response });
    } finally { active--; }
  });
  try {
    await page.goto(`${runPhantom.url}/runs/${original.id}`);
    await held.promise;
    expect((await request.post(runPhantom.url + "/v1/traces", { data: updated.body })).status()).toBe(200);
    await socketAction(page, 0, "open");
    await expect(page.locator("[data-connection-status=\"connected\"]")).toBeVisible();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    release.release();
    await expect(page.getByText("Committed before handshake captured answer", { exact: true })).toHaveCount(1);
    expect(failed).toEqual([]);
    expect(maximumActive).toBe(1);
    expect(requests).toBe(2);
    expect(await page.evaluate(() => (window as unknown as RefreshWindow).detailObservations.every(item => !item.aborted))).toBe(true);
  } finally {
    release.release();
    await attachObservations(page, info, failed, { requests, active, maximumActive, initialReplyWasRealPreUpdateDaemonResponse: true });
  }
});

test("missed reconnect updates and repeated refresh demands share one trailing real snapshot", async ({ page, request, runPhantom }, info) => {
  await observeRefresh(page);
  const original = trace(3192, "Before outage captured answer"), updated = trace(3192, "Committed during outage captured answer");
  expect((await request.post(runPhantom.url + "/v1/traces", { data: original.body })).status()).toBe(200);
  const held = gate(), release = gate();
  const failed: Array<{ url: string; error: string | undefined }> = [];
  page.on("requestfailed", request => failed.push({ url: request.url(), error: request.failure()?.errorText }));
  let requests = 0, active = 0, maximumActive = 0, holdNext = false;
  await page.route(`**/api/runs/detail/${original.id}`, async route => {
    requests++; maximumActive = Math.max(maximumActive, ++active);
    const hold = holdNext; holdNext = false;
    try {
      const response = await route.fetch();
      if (hold) { held.release(); await release.promise; }
      await route.fulfill({ response });
    } finally { active--; }
  });
  try {
    await page.goto(`${runPhantom.url}/runs/${original.id}`);
    await socketAction(page, 0, "open");
    await expect(page.getByText("Before outage captured answer", { exact: true })).toHaveCount(1);
    await expect.poll(() => active).toBe(0);
    const before = requests;
    holdNext = true;
    await socketAction(page, 0, "open", { event: "spans", data: { runIds: [original.id] } });
    await held.promise;
    await socketAction(page, 0, "disconnect");
    expect((await request.post(runPhantom.url + "/v1/traces", { data: updated.body })).status()).toBe(200);
    await expect.poll(() => page.evaluate(() => (window as unknown as RefreshWindow).daemonSockets.length)).toBe(2);
    await socketAction(page, 1, "open");
    for (let index = 0; index < 3; index++) await socketAction(page, 1, "open", { event: "spans", data: { runIds: [original.id] } });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(requests).toBe(before + 1);
    release.release();
    await expect(page.getByText("Committed during outage captured answer", { exact: true })).toHaveCount(1);
    await expect.poll(() => active).toBe(0);
    expect(requests).toBe(before + 2);
    expect(maximumActive).toBe(1);
    expect(failed).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as RefreshWindow).detailObservations.every(item => !item.aborted))).toBe(true);
  } finally { release.release(); await attachObservations(page, info, failed, { requests, active, maximumActive }); }
});

for (const destination of ["another run", "another page"] as const) {
  test(`switching to ${destination} aborts the old read and discards its queued refresh`, async ({ page, request, runPhantom }, info) => {
    await observeRefresh(page);
    const original = trace(destination === "another run" ? 3193 : 3194, "Obsolete selected answer"), next = trace(3195, "Current selected answer");
    for (const captured of [original, next]) expect((await request.post(runPhantom.url + "/v1/traces", { data: captured.body })).status()).toBe(200);
    const held = gate(), release = gate(), delivered = gate();
    const failed: Array<{ url: string; error: string | undefined }> = [];
    page.on("requestfailed", request => failed.push({ url: request.url(), error: request.failure()?.errorText }));
    let requests = 0;
    await page.route(`**/api/runs/detail/${original.id}`, async route => {
      requests++;
      try { const response = await route.fetch(); held.release(); await release.promise; await route.fulfill({ response }); }
      finally { delivered.release(); }
    });
    try {
      await page.goto(`${runPhantom.url}/runs/${original.id}`);
      await held.promise;
      await socketAction(page, 0, "open");
      await expect(page.locator("[data-connection-status=\"connected\"]")).toBeVisible();
      if (destination === "another run") {
        await page.locator(`[data-run-id="${next.id}"]`).click();
        await expect(page.getByText("Current selected answer", { exact: true })).toHaveCount(1);
      } else {
        await page.getByRole("link", { name: "Search", exact: true }).click();
        await expect(page).toHaveURL(/\/search$/);
      }
      await expect.poll(() => page.evaluate(id => (window as unknown as RefreshWindow).detailObservations.find(item => item.url.endsWith(id))?.aborted, original.id)).toBe(true);
      release.release(); await delivered.promise;
      expect(requests).toBe(1);
      await expect(page.getByText("Obsolete selected answer", { exact: true })).toHaveCount(0);
      if (destination === "another run") await expect(page.getByText("Current selected answer", { exact: true })).toHaveCount(1);
      expect(failed).toEqual([{ url: `${runPhantom.url}/api/runs/detail/${original.id}`, error: "net::ERR_ABORTED" }]);
    } finally { release.release(); await attachObservations(page, info, failed, { requests, destination }); }
  });
}

test("deletion aborts and clears pending refreshes; failed deletion resumes a fresh real snapshot", async ({ page, request, runPhantom }, info) => {
  await observeRefresh(page);
  const original = trace(3196, "Before deletion captured answer"), updated = trace(3196, "Retained after failed deletion answer");
  expect((await request.post(runPhantom.url + "/v1/traces", { data: original.body })).status()).toBe(200);
  const held = gate(), release = gate(), delivered = gate(), deleteHeld = gate(), deleteRelease = gate();
  const failed: Array<{ url: string; error: string | undefined }> = [];
  page.on("requestfailed", request => failed.push({ url: request.url(), error: request.failure()?.errorText }));
  let requests = 0, holdNext = false;
  await page.route(`**/api/runs/detail/${original.id}`, async route => {
    requests++;
    const hold = holdNext; holdNext = false;
    try { const response = await route.fetch(); if (hold) { held.release(); await release.promise; } await route.fulfill({ response }); }
    finally { if (hold) delivered.release(); }
  });
  await page.route(`**/api/runs/${original.id}`, async route => {
    expect(route.request().method()).toBe("DELETE"); deleteHeld.release(); await deleteRelease.promise;
    await route.fulfill({ status: 503, json: { error: "Delete temporarily unavailable" } });
  });
  try {
    await page.goto(`${runPhantom.url}/runs/${original.id}`); await socketAction(page, 0, "open");
    await expect(page.getByText("Before deletion captured answer", { exact: true })).toHaveCount(1);
    holdNext = true; await socketAction(page, 0, "open", { event: "spans", data: { runIds: [original.id] } }); await held.promise;
    expect((await request.post(runPhantom.url + "/v1/traces", { data: updated.body })).status()).toBe(200);
    await socketAction(page, 0, "open", { event: "spans", data: { runIds: [original.id] } });
    await page.getByRole("button", { name: "More actions" }).click(); page.once("dialog", dialog => dialog.accept());
    await page.getByRole("menuitem", { name: "Delete run", exact: true }).click(); await deleteHeld.promise;
    const whileDeleting = requests;
    await socketAction(page, 0, "open", { event: "spans", data: { runIds: [original.id] } });
    release.release(); await delivered.promise;
    expect(requests).toBe(whileDeleting);
    await expect(page.getByText("Before deletion captured answer", { exact: true })).toHaveCount(1);
    deleteRelease.release();
    await expect(page.getByRole("alert")).toHaveText("Delete temporarily unavailable");
    await expect(page.getByText("Retained after failed deletion answer", { exact: true })).toHaveCount(1);
    expect(requests).toBe(whileDeleting + 1);
    expect(failed).toEqual([{ url: `${runPhantom.url}/api/runs/detail/${original.id}`, error: "net::ERR_ABORTED" }]);
  } finally { release.release(); deleteRelease.release(); await attachObservations(page, info, failed, { requests }); }
});

test("a missing run still settles to not-found after initial handshake refresh", async ({ page, runPhantom }, info) => {
  await observeRefresh(page);
  const failed: Array<{ url: string; error: string | undefined }> = [];
  page.on("requestfailed", request => failed.push({ url: request.url(), error: request.failure()?.errorText }));
  const missing = "f".repeat(32);
  try {
    await page.goto(`${runPhantom.url}/runs/${missing}`);
    await socketAction(page, 0, "open");
    await expect(page.getByText("Trace not found", { exact: true })).toBeVisible();
    expect(failed).toEqual([]);
  } finally { await attachObservations(page, info, failed, { missingRun: missing, realDaemonNotFound: true }); }
});

for (const failure of ["HTTP 500", "dropped connection"] as const) {
  const fail = (route: Route) => failure === "HTTP 500"
    ? route.fulfill({ status: 500, json: { error: "Synthetic failure" } }) : route.abort("connectionreset");
  const reason = failure === "HTTP 500" ? "The local service answered with HTTP 500."
    : "The connection to the local service failed before the run arrived.";

  test(`a loaded run survives a failed background refresh (${failure}) and takes the next one`, async ({ page, request, runPhantom }, info) => {
    await observeRefresh(page);
    const original = trace(3197, "Before failed refresh answer"), updated = trace(3197, "After recovered refresh answer");
    expect((await request.post(runPhantom.url + "/v1/traces", { data: original.body })).status()).toBe(200);
    let failing = false, failures = 0;
    await page.route(`**/api/runs/detail/${original.id}`, route => failing ? (failures++, fail(route)) : route.continue());
    await page.goto(`${runPhantom.url}/runs/${original.id}`);
    await socketAction(page, 0, "open");
    await expect(page.getByText("Before failed refresh answer", { exact: true })).toHaveCount(1);
    await page.waitForLoadState("networkidle");
    failing = true;
    const isDetail = (item: Request) => item.url().endsWith(`/detail/${original.id}`);
    const settled = failure === "HTTP 500" ? page.waitForEvent("requestfinished", isDetail) : page.waitForEvent("requestfailed", isDetail);
    await socketAction(page, 0, "open", { event: "spans", data: { runIds: [original.id] } });
    await settled;
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(failures).toBeGreaterThan(0);
    const notice = page.getByRole("status").filter({ hasText: "Could not refresh:" });
    await expect(notice).toContainText(`${reason} This run may be out of date.`);
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(notice.getByRole("button", { name: "Retry", exact: true })).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`refresh-notice-${width}.png`), animations: "disabled" });
    }
    await expect(page.getByText("Before failed refresh answer", { exact: true })).toHaveCount(1);
    await expect(page.getByText("Trace not found", { exact: true })).toHaveCount(0);
    expect((await request.post(runPhantom.url + "/v1/traces", { data: updated.body })).status()).toBe(200);
    failing = false;
    await socketAction(page, 0, "open", { event: "spans", data: { runIds: [original.id] } });
    await expect(page.getByText("After recovered refresh answer", { exact: true })).toHaveCount(1);
    await expect(notice).toHaveCount(0);
  });

  test(`a first load that fails (${failure}) gives the reason and Retry loads the run`, async ({ page, request, runPhantom }, info) => {
    await observeRefresh(page);
    const original = trace(3198, "Loaded after retry answer");
    expect((await request.post(runPhantom.url + "/v1/traces", { data: original.body })).status()).toBe(200);
    let failing = true;
    await page.route(`**/api/runs/detail/${original.id}`, route => failing ? fail(route) : route.continue());
    await page.goto(`${runPhantom.url}/runs/${original.id}`);
    const panel = page.getByRole("alert").filter({ hasText: "The run did not load." });
    await expect(panel).toContainText(reason);
    await expect(page.getByText("Trace not found", { exact: true })).toHaveCount(0);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const retry = panel.getByRole("button", { name: "Retry", exact: true });
      await expect(retry).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`load-error-${width}.png`), animations: "disabled" });
    }
    await panel.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(panel).toContainText(reason);
    await expect(panel.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    failing = false;
    await panel.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.getByText("Loaded after retry answer", { exact: true })).toHaveCount(1);
    await expect(panel).toHaveCount(0);
  });
}

test("a failed first load recovers on the connection refresh, and a later 404 still means not found", async ({ page, request, runPhantom }) => {
  await observeRefresh(page);
  const original = trace(3199, "Loaded by connection refresh answer");
  expect((await request.post(runPhantom.url + "/v1/traces", { data: original.body })).status()).toBe(200);
  let mode: "fail" | "real" | "missing" = "fail";
  await page.route(`**/api/runs/detail/${original.id}`, route => mode === "real" ? route.continue()
    : route.fulfill({ status: mode === "fail" ? 500 : 404, json: { error: "Synthetic" } }));
  await page.goto(`${runPhantom.url}/runs/${original.id}`);
  await expect(page.getByText("The run did not load.", { exact: true })).toBeVisible();
  mode = "real";
  await socketAction(page, 0, "open");
  await expect(page.getByText("Loaded by connection refresh answer", { exact: true })).toHaveCount(1);
  mode = "missing";
  await socketAction(page, 0, "open", { event: "spans", data: { runIds: [original.id] } });
  await expect(page.getByText("Trace not found", { exact: true })).toBeVisible();
});

for (const place of ["error panel", "refresh notice"] as const) {
  test(`keyboard Retry in the ${place} keeps focus while it runs and hands it to the run heading`, async ({ page, request, runPhantom }) => {
    await observeRefresh(page);
    const original = trace(3200, "Focus fixture answer");
    expect((await request.post(runPhantom.url + "/v1/traces", { data: original.body })).status()).toBe(200);
    let mode: "real" | "fail" | "hold" = place === "error panel" ? "fail" : "real", active = 0;
    let release = gate(), succeed = false;
    await page.route(`**/api/runs/detail/${original.id}`, async route => {
      active++;
      const held = mode === "hold";
      if (held) await release.promise;
      if (mode === "fail" || (held && !succeed)) await route.fulfill({ status: 500, json: { error: "Synthetic" } });
      else await route.fulfill({ response: await route.fetch() });
      active--;
    });
    await page.goto(`${runPhantom.url}/runs/${original.id}`);
    if (place === "refresh notice") {
      await socketAction(page, 0, "open");
      await expect(page.getByText("Focus fixture answer", { exact: true })).toHaveCount(1);
      await expect.poll(() => active).toBe(0);
      mode = "fail";
      await socketAction(page, 0, "open", { event: "spans", data: { runIds: [original.id] } });
    }
    const container = place === "error panel" ? page.getByRole("alert").filter({ hasText: "The run did not load." })
      : page.getByRole("status").filter({ hasText: "Could not refresh:" });
    const retry = container.getByRole("button", { name: "Retry", exact: true });
    const busy = container.getByRole("button", { name: "Retrying…", exact: true });
    await retry.focus();
    mode = "hold";
    await page.keyboard.press("Enter");
    await expect(busy).toBeFocused();
    await expect(busy).toHaveAttribute("aria-busy", "true");
    if (place === "refresh notice") await expect(page.getByText("Focus fixture answer", { exact: true })).toHaveCount(1);
    release.release();
    await expect(retry).toBeFocused();
    release = gate(); succeed = true;
    await page.keyboard.press("Enter");
    await expect(busy).toBeFocused();
    release.release();
    await expect(page.getByText("Focus fixture answer", { exact: true })).toHaveCount(1);
    await expect(container).toHaveCount(0);
    await expect(page.locator("[data-run-heading]")).toBeFocused();
  });
}
