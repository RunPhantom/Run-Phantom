import { test as base, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { FIXTURE_PRIMARY_RUN_ID, saveRunPhantomRun, seedRunPhantomFixtures } from "./helpers";

const root = path.resolve(import.meta.dirname, "../..");
const test = base.extend<{ local: { url: string }; localEnv: Record<string, string> }>({
  localEnv: [{}, { option: true }],
  local: async ({ localEnv }, use, testInfo) => {
    const profile = mkdtempSync(path.join(realpathSync(tmpdir()), "runphantom-settings-ui-"));
    const socket = createServer();
    await new Promise<void>(resolve => socket.listen(0, "127.0.0.1", resolve));
    const port = (socket.address() as { port: number }).port;
    await new Promise<void>(resolve => socket.close(() => resolve()));
    const url = `http://127.0.0.1:${port}`;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("RUNPHANTOM_") && !/API_KEY|TOKEN|SECRET|PASSWORD|NODE_OPTIONS/.test(key)));
    const child: ChildProcess = spawn("bun", ["--no-env-file", path.join(root, "src/index.ts"), "serve"], { cwd: profile, env: { ...env, ...localEnv, HOME: profile, USERPROFILE: profile, RUNPHANTOM_PORT: String(port), RUNPHANTOM_BIND_HOST: "127.0.0.1", RUNPHANTOM_CLAUDE_CLI_CHAT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
    let logs = "";
    child.stdout?.on("data", data => { logs = (logs + data).slice(-16000); });
    child.stderr?.on("data", data => { logs = (logs + data).slice(-16000); });
    let launchError: Error | null = null;
    child.on("error", error => { launchError = error; });
    try {
      await expect.poll(async () => {
        if (launchError || child.exitCode !== null) throw new Error(`Local settings fixture failed: ${logs}`);
        return fetch(`${url}/health`, { signal: AbortSignal.timeout(500) }).then(response => response.ok).catch(() => false);
      }, { timeout: 15000 }).toBe(true);
      await use({ url });
    } finally {
      let reaped = true;
      if (!launchError && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGTERM");
        let timer: ReturnType<typeof setTimeout> | undefined;
        const wait = async () => {
          try { return await Promise.race([exited.then(() => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 2500); })]); }
          finally { clearTimeout(timer); }
        };
        if (!await wait()) { child.kill("SIGKILL"); reaped = await wait(); }
        expect.soft(reaped, "Isolated daemon did not exit; its private profile was retained.").toBe(true);
      }
      if (testInfo.status !== testInfo.expectedStatus) await testInfo.attach("isolated-daemon-log", { body: logs, contentType: "text/plain" });
      if (reaped) {
        try { rmSync(profile, { recursive: true, force: true }); }
        catch { expect.soft(false, "Isolated daemon profile could not be removed.").toBe(true); }
      }
      const profileRemoved = !existsSync(profile);
      try { await testInfo.attach("isolated-daemon-cleanup", { body: JSON.stringify({ pid: child.pid, reaped, profileRemoved }), contentType: "application/json" }); }
      catch { expect.soft(false, "Isolated daemon cleanup receipt could not be attached.").toBe(true); }
    }
  },
  // Daemon and default profile outlive the browser context and artifact finalizers.
  context: async ({ local: _local, context }, use) => { await use(context); },
});
const screenshot = async (page: import("@playwright/test").Page, name: string) => {
  if (process.env.RUNPHANTOM_F44_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.RUNPHANTOM_F44_SCREENSHOTS, `${name}.png`), fullPage: true });
};

test("settings saves real endpoints, refuses duplicates and preserves drafts after a failed save", async ({ page, local }) => {
  await page.goto(`${local.url}/settings`);
  await page.getByRole("tab", { name: "Agent endpoints" }).click();
  const panel = page.getByRole("tabpanel", { name: "Agent endpoints" });
  const name = panel.getByLabel("Agent name", { exact: true });
  const endpoint = panel.getByLabel("Replay endpoint URL", { exact: true });
  const add = panel.getByRole("button", { name: "Add agent endpoint" });
  await expect(name).toBeEnabled();
  let writes = 0;
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/agents" && request.method() === "PUT") writes++; });
  for (const invalid of ["https://example.test/replay", "http://127.0.0.1:65530/replay#fragment", `http://127.0.0.1/${"x".repeat(4096)}`]) {
    await name.fill("Refused endpoint"); await endpoint.fill(invalid); await add.click();
    await expect(panel.getByRole("alert")).toContainText("Use a local HTTP or HTTPS replay URL");
    await expect(name).toHaveValue("Refused endpoint"); await expect(endpoint).toHaveValue(invalid);
    await expect(panel.getByText("Endpoint Refused endpoint registered.", { exact: true })).toHaveCount(0);
  }
  expect(writes).toBe(0);
  expect((await (await page.request.get(`${local.url}/api/agents`)).json())["Refused endpoint"]).toBeUndefined();
  await name.fill("Reference replay"); await endpoint.fill("http://127.0.0.1:65530/replay"); await add.click();
  await expect(panel.getByRole("status")).toHaveText("Endpoint Reference replay registered.");
  expect((await (await page.request.get(`${local.url}/api/agents`)).json())["Reference replay"].url).toBe("http://127.0.0.1:65530/replay");
  await name.fill("Reference replay"); await endpoint.fill("http://127.0.0.1:65529/replay"); await add.click();
  await expect(panel.getByRole("alert")).toContainText("already exists");
  expect((await (await page.request.get(`${local.url}/api/agents`)).json())["Reference replay"].url).toBe("http://127.0.0.1:65530/replay");
  await page.route("**/api/agents", async route => { if (route.request().method() === "PUT") await route.fulfill({ status: 503, json: { error: "Registry is temporarily read-only" } }); else await route.continue(); });
  await name.fill("Second replay"); await add.click();
  await expect(panel.getByRole("alert")).toContainText("temporarily read-only");
  await expect(name).toHaveValue("Second replay"); await expect(endpoint).toHaveValue("http://127.0.0.1:65529/replay");
  expect((await (await page.request.get(`${local.url}/api/agents`)).json())["Second replay"]).toBeUndefined();
  await page.unroute("**/api/agents"); await add.click(); await expect(name).toHaveValue("");
  await panel.getByRole("button", { name: "Remove Second replay", exact: true }).click();
  await expect(panel.getByText("Second replay", { exact: true })).toHaveCount(0);
  expect((await (await page.request.get(`${local.url}/api/agents`)).json())["Second replay"]).toBeUndefined();
  await page.route("**/api/agents", async route => { if (route.request().method() === "GET") await route.fulfill({ json: {} }); else await route.continue(); });
  await name.fill("Readback mismatch"); await endpoint.fill("http://localhost:65528/replay"); await add.click();
  await expect(panel.getByRole("alert")).toContainText("did not retain this endpoint change");
  await expect(name).toHaveValue("Readback mismatch");
  await expect(panel.getByText("Endpoint Readback mismatch registered.", { exact: true })).toHaveCount(0);
  expect((await (await page.request.get(`${local.url}/api/agents`)).json())["Readback mismatch"].url).toBe("http://localhost:65528/replay");
  await page.unroute("**/api/agents");
  await page.reload(); await page.getByRole("tab", { name: "Agent endpoints" }).click();
  await expect(page.getByText("Reference replay", { exact: true })).toBeVisible();
  await expect(page.getByText("Readback mismatch", { exact: true })).toBeVisible();
  await screenshot(page, "settings-endpoints-desktop");
});

test("settings keeps an unread registry protected and supports narrow keyboard reflow", async ({ page, local }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await page.route("**/api/agents", async route => route.fulfill({ status: 503, json: { error: "Registry unavailable" } }));
  await page.goto(`${local.url}/settings`);
  const keys = page.getByRole("tab", { name: "API keys" }); await keys.focus(); await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Agent endpoints" })).toBeFocused();
  await expect(page.getByRole("alert")).toContainText("Registry unavailable");
  await expect(page.getByLabel("Agent name", { exact: true })).toBeDisabled();
  await page.unroute("**/api/agents"); await page.getByRole("button", { name: "Try loading again" }).click();
  await expect(page.getByLabel("Agent name", { exact: true })).toBeEnabled();
  await screenshot(page, "settings-endpoints-320");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole("tab", { name: "Agent endpoints" }).focus(); await page.keyboard.press("End");
  await expect(page.getByRole("tab", { name: "Debug" })).toBeFocused();
  await page.getByRole("button", { name: "show again" }).click(); await expect(page.getByRole("button", { name: "reset" })).toBeVisible();
});

test("settings reports key status and clipboard refusal without claiming success", async ({ page, local }) => {
  await page.route("**/api/secrets", route => route.fulfill({ status: 503, json: { error: "Key status unavailable" } }));
  await page.goto(`${local.url}/settings`);
  await expect(page.getByRole("alert")).toContainText("Saved key status is unavailable");
  await page.unroute("**/api/secrets"); await page.getByRole("button", { name: "Try loading key status again" }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.getByRole("tab", { name: "Agent endpoints" }).click();
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new Error("denied")) } });
    document.execCommand = () => false;
  });
  await page.getByRole("button", { name: "Copy setup prompt", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Clipboard access was denied");
  await expect(page.getByRole("button", { name: "Copied", exact: true })).toHaveCount(0);
});

test("settings ignores a late save after changing tabs and unknown routes recover", async ({ page, local }) => {
  await page.goto(`${local.url}/settings`); await page.getByRole("tab", { name: "Agent endpoints" }).click();
  await expect(page.getByLabel("Agent name", { exact: true })).toBeEnabled();
  await page.getByLabel("Agent name", { exact: true }).fill("Delayed replay"); await page.getByLabel("Replay endpoint URL", { exact: true }).fill("http://127.0.0.1:65530/replay");
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let admitted!: () => void; const admittedPromise = new Promise<void>(resolve => { admitted = resolve; });
  const pending = new Set<Promise<void>>();
  const handler = (route: import("@playwright/test").Route) => {
    const work = (async () => { if (route.request().method() !== "PUT") return route.continue(); const response = await route.fetch(); admitted(); await gate; await route.fulfill({ response }); })();
    pending.add(work); void work.then(() => pending.delete(work), () => pending.delete(work)); return work;
  };
  await page.route("**/api/agents", handler);
  try {
    await page.getByRole("button", { name: "Add agent endpoint" }).click(); await admittedPromise;
    await page.getByRole("tab", { name: "Debug" }).click(); release(); await Promise.all([...pending]);
    await expect(page.getByRole("tabpanel", { name: "Debug" })).toBeVisible();
    await expect(page.getByText("Endpoint Delayed replay registered.", { exact: true })).toHaveCount(0);
    await page.getByRole("tab", { name: "Agent endpoints" }).click(); await expect(page.getByText("Delayed replay", { exact: true })).toBeVisible();
  } finally { release(); await page.unroute("**/api/agents", handler); await Promise.all([...pending]); }
  await page.goto(`${local.url}/missing-reference-page`); await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await screenshot(page, "missing-route-desktop"); await page.getByRole("button", { name: "Back to runs" }).click(); await expect(page).toHaveURL(/\/runs/);
});


test("settings keeps saved keys write-only and clears the actual local store", async ({ page, local }) => {
  await page.goto(`${local.url}/settings`);
  const panel = page.getByRole("tabpanel", { name: "API keys" });
  const input = panel.getByLabel("OpenAI", { exact: true });
  await expect(panel.getByText("Checking saved key status…", { exact: true })).toHaveCount(0);
  const synthetic = "fixture-only-key-with-no-provider-authorization";
  await input.fill(synthetic); await panel.getByRole("button", { name: "Save OpenAI key" }).click();
  await expect(panel.getByText("saved", { exact: true })).toBeVisible(); await expect(input).toHaveValue("");
  const savedResponse = await page.request.get(`${local.url}/api/secrets`); const body = await savedResponse.text();
  expect(body).not.toContain(synthetic); expect(JSON.parse(body).keys.openai.stored).toBe(true);
  await page.reload(); await expect(panel.getByText("saved", { exact: true })).toBeVisible(); await expect(input).toHaveValue("");
  // Enter in the empty saved field used to delete the stored key without confirmation.
  await input.focus(); await input.press("Enter");
  await expect(panel.getByText("saved", { exact: true })).toBeVisible();
  expect((await (await page.request.get(`${local.url}/api/secrets`)).json()).keys.openai.stored).toBe(true);
  await input.fill("fixture key with a space"); await panel.getByRole("button", { name: "Save OpenAI key" }).click();
  await expect(panel.getByRole("alert")).toContainText("must not contain spaces, line breaks or control characters");
  expect((await (await page.request.get(`${local.url}/api/secrets`)).json()).keys.openai.stored).toBe(true);
  await input.fill("");
  await page.setViewportSize({ width: 390, height: 844 });
  expect((await input.boundingBox())?.height).toBeGreaterThanOrEqual(40);
  await page.setViewportSize({ width: 1440, height: 900 });
  await panel.getByRole("button", { name: "Clear saved OpenAI key" }).click(); await expect(panel.getByText("saved", { exact: true })).toHaveCount(0);
  expect((await (await page.request.get(`${local.url}/api/secrets`)).json()).keys.openai.stored).toBe(false);
  await screenshot(page, "settings-keys-desktop");
});

test("settings saves and clears a write-only Google Gemini key", async ({ page, local }) => {
  await page.goto(`${local.url}/settings`);
  const panel = page.getByRole("tabpanel", { name: "API keys" });
  await expect(panel.getByText("Checking saved key status…", { exact: true })).toHaveCount(0);
  const input = panel.getByLabel("Google Gemini", { exact: true });
  await expect(input).toHaveAttribute("type", "password");
  await expect(panel.getByText("Used when the Playground calls Gemini models.", { exact: true })).toBeVisible();
  const synthetic = "fixture-only-gemini-key-without-authority";
  await input.fill(synthetic); await panel.getByRole("button", { name: "Save Google Gemini key" }).click();
  await expect(input).toHaveValue(""); await expect(input).toHaveAttribute("placeholder", "********");
  const body = await (await page.request.get(`${local.url}/api/secrets`)).text();
  expect(body).not.toContain(synthetic);
  expect(JSON.parse(body).keys.gemini).toEqual({ configured: true, source: "store", env_var: "GEMINI_API_KEY", stored: true, env_available: false });
  await panel.getByRole("button", { name: "Clear saved Google Gemini key" }).click();
  await expect.poll(async () => (await (await page.request.get(`${local.url}/api/secrets`)).json()).keys.gemini.stored).toBe(false);
});

test.describe("provider keys set in the daemon's environment", () => {
  const openaiValue = "fixture-env-openai-value-never-shown";
  const anthropicValue = "fixture-env-anthropic-value-never-shown";
  test.use({ localEnv: { OPENAI_API_KEY: openaiValue, ANTHROPIC_API_KEY: anthropicValue } });

  test("settings names the variable, never its value, and a saved key takes precedence", async ({ page, local }) => {
    await page.goto(`${local.url}/settings`);
    const panel = page.getByRole("tabpanel", { name: "API keys" });
    await expect(panel.getByText("Checking saved key status…", { exact: true })).toHaveCount(0);
    await expect(panel.getByText("Using OPENAI_API_KEY from the environment. Save a key here to use it instead.", { exact: true })).toBeVisible();
    await expect(panel.getByText("Using ANTHROPIC_API_KEY from the environment. Save a key here to use it instead.", { exact: true })).toBeVisible();

    await panel.getByLabel("OpenAI", { exact: true }).fill("fixture-saved-openai-key");
    await panel.getByRole("button", { name: "Save OpenAI key" }).click();
    await expect(panel.getByText("Using the saved key. OPENAI_API_KEY is also set; clear the saved key to use it.", { exact: true })).toBeVisible();
    const status = await (await page.request.get(`${local.url}/api/secrets`)).text();
    expect(JSON.parse(status).keys.openai).toMatchObject({ configured: true, source: "store", stored: true, env_available: true });
    expect(status).not.toContain(openaiValue);
    expect(status).not.toContain(anthropicValue);
    expect(await page.content()).not.toContain(openaiValue);
    expect(await page.content()).not.toContain(anthropicValue);

    await panel.getByRole("button", { name: "Clear saved OpenAI key" }).click();
    await expect(panel.getByText("Using OPENAI_API_KEY from the environment. Save a key here to use it instead.", { exact: true })).toBeVisible();
  });

  test("the summary consent names the environment variable it will use", async ({ page, local }) => {
    const summaryCalls: string[] = [];
    page.on("request", sent => { if (new URL(sent.url()).pathname === "/api/summarize") summaryCalls.push(sent.url()); });
    expect((await page.request.put(`${local.url}/api/saved-runs/events/env-key-summary`, { data: {
      event_name: "support-agent", timestamp: new Date().toISOString(), user_input: "Where is my order?", assistant_output: "It ships tomorrow.",
      summary: "Asked “Where is my order?”.", properties: { summary_source: "local", local_summary: "Asked “Where is my order?”." },
    } })).ok()).toBe(true);
    await page.goto(`${local.url}/saved/env-key-summary`);
    const summary = page.getByRole("region", { name: "Saved run summary", exact: true });
    await summary.getByRole("button", { name: "Summarize with Anthropic…", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Send this run to Anthropic?", exact: true });
    await expect(dialog).toContainText("using the key in ANTHROPIC_API_KEY.");
    expect(await page.content()).not.toContain(anthropicValue);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(summaryCalls).toEqual([]);
  });
});

test("settings shows each provider's key source, a masked hint and a connection check result", async ({ page, local }) => {
  await page.goto(`${local.url}/settings`);
  const panel = page.getByRole("tabpanel", { name: "API keys" });
  await expect(panel.getByText("Checking saved key status…", { exact: true })).toHaveCount(0);
  await expect(panel.getByRole("heading", { name: "Providers", exact: true })).toBeVisible();
  await expect(panel.getByText("Not set", { exact: true })).toHaveCount(3);
  await expect(panel.getByRole("button", { name: /^Test .* connection$/ })).toHaveCount(0);

  const key = "sk-proj-settings-Z9y8";
  await panel.getByLabel("OpenAI", { exact: true }).fill(key);
  await panel.getByRole("button", { name: "Save OpenAI key" }).click();
  await expect(panel.getByText("saved", { exact: true })).toBeVisible();
  await expect(panel.getByText("sk-proj-…Z9y8", { exact: true })).toBeVisible();
  await expect(panel.getByText("Not set", { exact: true })).toHaveCount(2);
  expect(await page.content()).not.toContain(key);

  const calls: string[] = [];
  await page.route("**/api/secrets/openai/test", async route => {
    calls.push(route.request().method());
    await route.fulfill({ json: { provider: "openai", ok: false, source: "store", checkedAt: Date.now() - 60_000, latencyMs: 212, modelCount: null, modelCountComplete: false, failure: "auth", message: "OpenAI rejected this key (HTTP 401). Paste a new key to replace it.", httpStatus: 401, providerMessage: "Incorrect API key provided." } });
  });
  const test = panel.getByRole("button", { name: "Test OpenAI connection", exact: true });
  await test.click();
  const result = panel.getByRole("status").filter({ hasText: "OpenAI rejected this key" });
  await expect(result).toContainText("Paste a new key to replace it.");
  await expect(result).toContainText("212 ms");
  await expect(result).toContainText("OpenAI said: Incorrect API key provided.");
  expect(calls).toEqual(["POST"]);

  await page.route("**/api/secrets/openai/test", route => route.fulfill({ json: { provider: "openai", ok: true, source: "store", checkedAt: Date.now(), latencyMs: 180, modelCount: 103, modelCountComplete: true, failure: null, message: "OpenAI accepted the key and listed 103 models.", httpStatus: 200, providerMessage: null } }));
  await test.click();
  await expect(panel.getByRole("status").filter({ hasText: "OpenAI accepted the key and listed 103 models." })).toBeVisible();
  await expect(test).toBeDisabled();
  await expect(test).toHaveText(/^Test again in \d+ s$/);

  await panel.getByRole("button", { name: "Clear saved OpenAI key" }).click();
  await expect(panel.getByText("Not set", { exact: true })).toHaveCount(3);
  await expect(panel.getByText("OpenAI accepted the key", { exact: false })).toHaveCount(0);
  await expect(test).toHaveCount(0);
  await screenshot(page, "settings-providers-desktop");
});

test("settings pricing deep link explains cost sources and keeps the consent checkbox", async ({ page, local }) => {
  await page.goto(`${local.url}/settings#pricing`);
  await expect(page.getByRole("tab", { name: "API keys" })).toHaveAttribute("aria-selected", "true");
  const pricing = page.getByRole("region", { name: "Cost estimates", exact: true });
  await expect(pricing).toBeInViewport();
  await expect(pricing).toContainText("Off. Models missing from the bundled list show no cost.");
  await pricing.getByRole("checkbox", { name: /fetch public model pricing/i }).check();
  await expect(pricing).toContainText("On. Models missing from the bundled list are priced from OpenRouter.");
  await pricing.getByRole("checkbox", { name: /fetch public model pricing/i }).uncheck();
});

test("settings data shows where runs live, downloads a backup and deletes runs only after confirmation", async ({ page, local }, testInfo) => {
  await seedRunPhantomFixtures(local.url);
  await saveRunPhantomRun(local.url, FIXTURE_PRIMARY_RUN_ID);
  expect((await page.request.post(`${local.url}/api/evaluations/datasets`, { data: { name: "My refund cases" } })).status()).toBe(201);
  const before = await (await page.request.get(`${local.url}/api/data`)).json() as { runs: number; steps: number; savedRuns: number; dbPath: string };
  expect(before.runs).toBeGreaterThan(0);
  await page.goto(`${local.url}/settings#data`);
  const debugTab = page.getByRole("tab", { name: "Debug" });
  await expect(debugTab).toHaveAttribute("aria-selected", "true");
  const panel = page.getByRole("tabpanel", { name: "Debug" });
  const stored = panel.getByRole("list", { name: "Stored data", exact: true });
  await expect(stored.getByRole("listitem").filter({ hasText: /^Runs/ })).toContainText(String(before.runs));
  await expect(stored.getByRole("listitem").filter({ hasText: "Saved runs" })).toContainText(String(before.savedRuns));
  await expect(panel.getByText(before.dbPath, { exact: true })).toBeVisible();
  await expect(panel.getByText(/^http:\/\/127\.0\.0\.1:\d+\/v1\/traces$/)).toBeVisible();

  const downloading = page.waitForEvent("download");
  await panel.getByRole("button", { name: "Download backup", exact: true }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^runphantom-backup-[\d-]+\.db$/);
  const file = testInfo.outputPath("backup.db");
  await download.saveAs(file);
  expect(readFileSync(file).subarray(0, 15).toString("utf8")).toBe("SQLite format 3");

  const runs = (count: number) => count === 1 ? "1 run" : `${count} runs`;
  const remove = panel.getByRole("button", { name: "Delete all runs…", exact: true });
  await remove.click();
  const dialog = page.getByRole("alertdialog", { name: `Delete ${runs(before.runs)}?`, exact: true });
  await expect(dialog).toContainText(new RegExp(`Kept: ${before.savedRuns} saved runs?, datasets, experiments, conversations, live checks, prompts`));
  await expect(dialog).toContainText("can hold copies of text from your runs. Those copies stay. To erase everything, run runphantom reset");
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(remove).toBeFocused();
  expect((await (await page.request.get(`${local.url}/api/data`)).json()).runs).toBe(before.runs);

  await remove.click();
  await dialog.getByRole("button", { name: `Delete ${runs(before.runs)}`, exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const deleted = panel.getByRole("status").filter({ hasText: "Deleted all runs. Datasets, experiments, conversations, live checks, saved runs and settings were kept, with the text that they copied from runs." });
  await expect(deleted).toBeVisible();
  await expect(deleted).toBeFocused();
  const after = await (await page.request.get(`${local.url}/api/data`)).json() as { runs: number; savedRuns: number };
  expect(after).toMatchObject({ runs: 0, savedRuns: before.savedRuns });
  await expect(stored.getByRole("listitem").filter({ hasText: /^Runs/ })).toContainText("0");
  await expect(remove).toBeDisabled();
  await screenshot(page, "settings-data-desktop");
  await page.goto(`${local.url}/evaluations`);
  await expect(page.getByText("My refund cases").first()).toBeVisible();
});

test("the privacy note and the key descriptions name the features that send content away", async ({ page, local }) => {
  await page.goto(`${local.url}/settings`);
  await page.getByRole("tab", { name: "API keys" }).click();
  const panel = page.getByRole("tabpanel", { name: "API keys" }), note = panel.getByRole("note");
  await expect(note).toContainText("What leaves this machine");
  for (const feature of ["chat beside each page", "Claude Code, Codex or OpenCode", "coding agent asks", "demo chat", "opening a run", "run summary", "AI review", "model judge", "Playground", "prompt runs", "model comparisons", "plays the user", "connection test"]) await expect(note).toContainText(feature);
  const features = ["coding agent asks", "Playground", "prompt run", "model comparison", "model judge", "played conversation"];
  for (const [provider, only] of [["OpenAI", "AI review of runs"], ["Anthropic", "run summaries"]] as const) {
    const usage = panel.getByText(new RegExp(`^Used for .*${provider} model in `));
    for (const feature of [only, ...features]) await expect(usage).toContainText(feature);
  }
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await screenshot(page, `settings-providers-${width}`);
  }
});

test("each settings section keeps its address after a reload, and the keys come before the privacy note", async ({ page, local }) => {
  await page.goto(`${local.url}/settings`);
  const tab = (name: string) => page.getByRole("tab", { name, exact: true });
  await tab("Data and debug").click();
  await expect(page).toHaveURL(`${local.url}/settings#debug`);
  await page.reload();
  await expect(page.getByRole("tabpanel", { name: "Data and debug" })).toBeVisible();
  await tab("Data and debug").press("ArrowUp");
  await expect(tab("Agent endpoints")).toBeFocused();
  await expect(page).toHaveURL(`${local.url}/settings#agents`);
  await page.reload();
  await expect(tab("Agent endpoints")).toHaveAttribute("aria-selected", "true");
  await page.getByLabel("Agent name").fill("half-typed");
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(`${local.url}/settings`);
  await expect(page.getByLabel("Agent name")).toHaveValue("half-typed");
  await tab("Provider API keys").click();
  await expect(page).toHaveURL(`${local.url}/settings#keys`);
  const note = page.getByRole("tabpanel", { name: "Provider API keys" }).getByRole("note");
  const [key, privacy] = [await page.getByPlaceholder("sk-...", { exact: true }).boundingBox(), await note.boundingBox()];
  expect(key!.y).toBeLessThan(privacy!.y);
});
