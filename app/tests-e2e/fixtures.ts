import { test as base, expect } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { phaseReport, startFixtureDaemon, type RuntimeProvenance } from "./daemon-runtime";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");

export type RunPhantomHandle = {
  url: string;
  dbPath: string;
  port: number;
};

type ManagedRunPhantomHandle = RunPhantomHandle & { runtime: RuntimeProvenance };

export const test = base.extend<{ runPhantom: ManagedRunPhantomHandle; localNetworkOnly: void }>({
  // Refuse invalid runtime authority before requesting a browser.
  localNetworkOnly: [async ({ runPhantom: _runPhantom, page }, use) => {
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      const isDocumentLocal = ["about:", "blob:", "data:"].includes(url.protocol);
      if (isLocal || isDocumentLocal) await route.continue();
      else await route.abort("blockedbyclient");
    });
    await use();
  }, { auto: true }],
  runPhantom: async ({}, use, testInfo) => {
    const began = performance.now(); const daemon = await startFixtureDaemon(REPO_ROOT, process.env, testInfo.workerIndex);
    await testInfo.attach("runphantom-runtime-start", { body: JSON.stringify(daemon.runtime, null, 2), contentType: "application/json" });
    const ready = performance.now(); try {
      await use(daemon);
    } finally {
      const used = performance.now();
      const cleanup = await daemon.stop();
      console.log(`PHASE ${JSON.stringify({ start: Math.round(ready - began), use: Math.round(used - ready), stop: Math.round(performance.now() - used) })} ${phaseReport()}`);
      await testInfo.attach("runphantom-runtime-cleanup", { body: JSON.stringify({ runtime: daemon.runtime, ...cleanup }, null, 2), contentType: "application/json" });
    }
  },
});

export { expect };
export const REPO_ROOT_PATH = REPO_ROOT;
