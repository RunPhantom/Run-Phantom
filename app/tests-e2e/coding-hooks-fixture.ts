import { expect, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { capabilityOwnerKey } from "../../src/coding-hooks/capability";
import { REPO_ROOT_PATH, type RunPhantomHandle } from "./fixtures";
import type { RuntimeProvenance } from "./daemon-runtime";

type Daemon = RunPhantomHandle & { runtime: RuntimeProvenance };
const fixtureEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SystemRoot|windir|TEMP|TMP|TMPDIR)$/i.test(key)));

export async function installHook(page: Page, daemon: Daemon, workspace: string) {
  mkdirSync(workspace);
  const response = await fetch(daemon.url + "/api/coding-hooks/claude/manage", {
    method: "POST",
    headers: { "content-type": "application/json", "x-runphantom-hook-owner": capabilityOwnerKey(daemon.dbPath) },
    body: JSON.stringify({ action: "install", scope: "local", workspace, captureMode: "full", fullConsent: true }),
  });
  if (daemon.runtime.platform !== "win32") {
    expect(response.status).toBe(200);
    const receipt = await response.json() as { installationId: string; captureVerified: boolean };
    expect(receipt.captureVerified).toBe(false);
    expect(receipt.installationId).toMatch(/^[a-f0-9]{32}$/);
    return receipt;
  }

  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ status: "unavailable", reason: "unavailable" });
  expect(existsSync(path.join(workspace, ".claude"))).toBe(false);
  expect(existsSync(path.join(daemon.runtime.profile, ".claude", "projects"))).toBe(false);
  expect(existsSync(path.join(daemon.runtime.stateDirectory, "coding-hooks"))).toBe(false);
  const rows = execFileSync("bun", ["--no-env-file", "--no-install", "-e", `
    import { Database } from "bun:sqlite";
    const db = new Database(process.argv.at(-1), { readonly: true });
    try { console.log(JSON.stringify(db.query("SELECT (SELECT COUNT(*) FROM coding_hook_installations) AS installations, (SELECT COUNT(*) FROM coding_hook_sessions) AS sessions").get())); }
    finally { db.close(true); }
  `, "--", daemon.dbPath], { env: fixtureEnv, encoding: "utf8", timeout: 3000, maxBuffer: 4096 });
  expect(JSON.parse(rows)).toEqual({ installations: 0, sessions: 0 });
  const runs = await fetch(daemon.url + "/api/runs");
  expect(runs.status).toBe(200);
  expect(await runs.json()).toEqual([]);
  await page.goto(daemon.url + "/runs");
  await expect(page.getByRole("heading", { name: "No runs captured yet.", exact: true })).toBeVisible();
  return null;
}

// Build a trace in a separate in-memory store and use the ordinary import route for rendering.
export function createHookReplay(url: string, sample:
  | { event: "SessionStart" | "PostToolUse"; records: unknown[]; fields?: Record<string, unknown> }
  | { event: "contexts"; records: { agentId?: string; record: unknown }[] }
) {
  const trace = execFileSync("bun", ["--no-env-file", "--no-install", path.join(REPO_ROOT_PATH, "tests/fixtures/coding-hooks-browser-trace.ts")], {
    env: fixtureEnv, encoding: "utf8", input: JSON.stringify(sample), timeout: 3000, maxBuffer: 128 * 1024,
  });
  const { run, spans } = JSON.parse(trace) as { run: { id: string }; spans: unknown[] };
  return async () => {
    const response = await fetch(url + "/api/import-run", { method: "POST", headers: { "content-type": "application/json" }, body: trace });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, runId: run.id, spansImported: spans.length });
  };
}
