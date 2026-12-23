import { test as base, expect } from "@playwright/test";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { freemem } from "node:os";
let tests = 0;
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
      if (tests++ % 8 === 0) {
        const states: Record<string, number> = {};
        for (const line of spawnSync("netstat", ["-an"], { encoding: "utf8" }).stdout.split("\n")) { const state = /TCP.*\s([A-Z_]+)\s*$/.exec(line)?.[1]; if (state) states[state] = (states[state] ?? 0) + 1; }
        const tasks = process.platform === "win32" ? spawnSync("tasklist", ["/fo", "csv", "/nh"], { encoding: "utf8" }).stdout.split("\n").map(line => line.split('","')[0].replace('"', "")) : [];
        const names: Record<string, number> = {}; for (const name of tasks) names[name] = (names[name] ?? 0) + 1;
        console.log(`MACHINE ${JSON.stringify({ worker: testInfo.workerIndex, tests, freeMb: Math.round(freemem() / 1048576), states, processes: tasks.length, most: Object.entries(names).sort((a, b) => b[1] - a[1]).slice(0, 6) })}`);
      }
      console.log(`PHASE ${JSON.stringify({ start: Math.round(ready - began), use: Math.round(used - ready), stop: Math.round(performance.now() - used) })} ${phaseReport()}`);
      await testInfo.attach("runphantom-runtime-cleanup", { body: JSON.stringify({ runtime: daemon.runtime, ...cleanup }, null, 2), contentType: "application/json" });
    }
  },
});

export { expect };
export const REPO_ROOT_PATH = REPO_ROOT;
