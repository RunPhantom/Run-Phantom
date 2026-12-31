import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, getDrizzleDb } from "../src/db";
import { createComparisonProviderClient } from "../src/prompts/providers";
import { createServer } from "../src/server";
import { closeLocalDaemon, type LocalDaemon } from "./helpers/local-daemon";

/**
 * Rows and exports exactly as commit 03c3a804 wrote them. Each store holds text such as "permissions:\n  id-token: write" or
 * "Login: Password: required", which redactNestedText hides in new text. Never write this file with newer code.
 */
type Value = string | number | null | { base64: string };
const saved = JSON.parse(readFileSync(path.join(import.meta.dir, "fixtures/saved-before-nested-redaction.json"), "utf8")) as {
  ids: { runs: string[]; snapshots: string[]; prompts: string[]; comparison: string; dataset: string; sets: string[]; findings: string; reports: string[] };
  cases: Array<Record<string, unknown> & { input: string }>; bundles: Record<"run" | "snapshots" | "dataset", unknown>; tables: Record<string, Array<Record<string, Value>>>;
};
const { ids, bundles } = saved, E = "/api/evaluations", ATTACHMENT = new URLSearchParams({ attachment: JSON.stringify({ kind: "run", id: ids.runs[0] }) });
const directory = mkdtempSync(path.join(realpathSync(tmpdir()), "rp-saved-earlier-")), database = path.join(directory, "saved.db");
const before = { ...process.env };
let daemon: LocalDaemon, base: string;

async function call(route: string, method = "GET", body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(base + route, { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
  const text = await response.text();
  try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text }; }
}
const opened = async (route: string, method?: string, body?: unknown) => {
  const answer = await call(route, method, body);
  expect({ route, status: answer.status, error: answer.body.error }).toEqual({ route, status: answer.status < 300 ? answer.status : 200, error: undefined });
  return answer.body;
};

beforeAll(async () => {
  Object.assign(process.env, { RUNPHANTOM_DB_PATH: database, RUNPHANTOM_SECRET_STORE_PATH: path.join(directory, "secrets.json"), RUNPHANTOM_CLAUDE_CLI_CHAT: "0", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" });
  closeDb(); getDrizzleDb(); closeDb();
  const db = new Database(database);
  db.exec("PRAGMA foreign_keys=OFF");
  for (const [table, rows] of Object.entries(saved.tables)) for (const row of rows) {
    const names = Object.keys(row);
    db.query(`INSERT OR REPLACE INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...Object.values(row).map(value => value && typeof value === "object" ? Buffer.from(value.base64, "base64") : value));
  }
  db.close();
  const client = createComparisonProviderClient({ credentials: { openai: "fixture-token", anthropic: "fixture-token" }, provenance: "controlled-http-fixture",
    transport: () => { throw new Error("Nothing here may call a provider"); } });
  daemon = await createServer(0, { comparisons: { client, budgets: { openai: 1_000_000, anthropic: 1_000_000 } } });
  daemon.server.listen(0, "127.0.0.1");
  await once(daemon.server, "listening");
  base = `http://127.0.0.1:${(daemon.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await closeLocalDaemon(daemon, database);
  for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
  Object.assign(process.env, before);
  rmSync(directory, { recursive: true, force: true });
});

test("runs keep the receipts of their steps, and are exported and imported", async () => {
  for (const id of ids.runs) {
    const { spans } = await opened(`/api/runs/${id}/export`) as { spans: Array<{ name: string; otlp_evidence: string }> };
    expect(JSON.stringify(JSON.parse(spans.find(({ name }) => name === "read_file")!.otlp_evidence).attributes)).toContain("id-token: write");
  }
  await opened("/api/import-run", "POST", bundles.run);
});

test("a screen with a label such as \"Login: Password: required\" hides neither itself nor the others", async () => {
  const list = JSON.stringify(await opened("/api/verification/snapshots"));
  for (const id of ids.snapshots) { expect(list).toContain(id); await opened(`/api/verification/snapshots/${id}`); }
  await opened("/api/verification/snapshot-diff", "POST", { beforeId: ids.snapshots[0], afterId: ids.snapshots[1] });
  expect(await opened("/api/verification/snapshots/export", "POST", { ids: [ids.snapshots[1]] })).toEqual(bundles.snapshots);
  await opened("/api/verification/snapshots/import", "POST", { artifact: bundles.snapshots, runId: ids.runs[0] });
});

test("test reports, findings, their comparison and completion reports open and are exported", async () => {
  for (const id of ids.sets) { await opened(`${E}/evidence/sets/${id}?revision=1`); await opened(`${E}/evidence/sets/${id}/export?revision=1&format=json`); }
  await opened(`${E}/evidence/sets?${ATTACHMENT}`);
  await opened(`${E}/findings/comparisons/${ids.findings}`); await opened(`${E}/findings/comparisons/${ids.findings}/export`); await opened(`${E}/findings/comparisons?${ATTACHMENT}`);
  for (const id of ids.reports) await opened(`${E}/claims/reports/${id}?${ATTACHMENT}`);
  await opened(`${E}/evidence/sets/${ids.sets[1]}/reparse`, "POST", { expectedRevision: 1, operationKey: randomUUID() });
});

test("prompts and the answers of a comparison open, are exported and used", async () => {
  for (const id of ids.prompts) { await opened(`/api/prompts/${id}/revisions/1`); await opened(`/api/prompts/${id}/revisions/1/export`); }
  expect(JSON.stringify(await opened(`/api/prompts/${ids.prompts[1]}/revisions/1/compile`, "POST", { variables: { x: "one" } }))).toContain("password: string");
  expect(JSON.stringify(await opened(`/api/prompts/comparisons/${ids.comparison}`))).toContain("Login: Password: required");
});

test("a dataset is changed and imported with every input it had", async () => {
  const { version } = await opened(`${E}/datasets/${ids.dataset}`);
  const changed = await opened(`${E}/datasets/${ids.dataset}`, "PUT", { expectedVersion: version, cases: saved.cases.map(item => ({ ...item, tags: ["changed"] })) });
  const imported = await opened(`${E}/datasets/import`, "POST", bundles.dataset);
  for (const { cases } of [changed, imported]) expect(cases.map(({ input }: { input: string }) => input)).toEqual(saved.cases.map(({ input }) => input));
});

test("a secret that was refused before is still refused, in new text and in files made by hand", async () => {
  const secret = "db:\n  host: a\n  password: hunter2-blue", refused = async (route: string, body: unknown, method = "POST") => {
    const { status, body: answer } = await call(route, method, body);
    expect({ route, isRefused: status >= 400 && status < 500 }).toEqual({ route, isRefused: true }); expect(JSON.stringify(answer)).not.toContain("hunter2-blue");
  };
  // The receipt of a step is JSON inside the JSON of the file.
  const inText = (text: string, times: number): string => times ? inText(JSON.stringify(text).slice(1, -1), times - 1) : text;
  const forged = (bundle: unknown, text: string, times: number) => {
    const file = JSON.stringify(bundle), changed = file.replaceAll(inText(text, times), inText(secret, times));
    expect(changed).not.toBe(file);
    return JSON.parse(changed);
  };
  await refused("/api/import-run", forged(bundles.run, "permissions:\n  id-token: write", 2));
  await refused("/api/verification/snapshots/import", { artifact: forged(bundles.snapshots, "Login: Password: required", 1), runId: ids.runs[0] });
  await refused("/api/prompts", { operationKey: randomUUID(), name: "New", template: secret });
  await refused(`${E}/datasets`, { name: "New", cases: [{ ...saved.cases[0], id: undefined, input: secret }] });
});
