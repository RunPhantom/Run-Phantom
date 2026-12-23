import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb } from "../../src/db";
import type { DatasetCaseDraft, DatasetRevision, Experiment } from "../../src/evaluations/protocol";
import type { PromptRunView } from "../../src/evaluations/prompt-runs-protocol";
import { createComparisonProviderClient } from "../../src/prompts/providers";
import type { PromptRevision } from "../../src/prompts/protocol";
import { createServer } from "../../src/server";

export interface Answer { text?: string; finish?: string; status?: number; usage?: Record<string, unknown> | null; hold?: Promise<unknown> }
type Client = ReturnType<typeof createComparisonProviderClient>;
export interface PromptDaemonOptions { budgetMicrousd?: number; key?: string | null; client?: Partial<Client> }

/** A real daemon on its own database. Model calls go to a loopback provider that answers what the test says. */
export async function startPromptDaemon(options: PromptDaemonOptions = {}) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "rp-w3-g-"))), previous = process.env.RUNPHANTOM_DB_PATH;
  closeDb(); process.env.RUNPHANTOM_DB_PATH = join(directory, "workspace.db");
  const prompts: string[] = []; let active = 0, peak = 0;
  let answer: (prompt: string) => Answer = () => ({ text: "Order received." });
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { model: string; messages: Array<{ content: string }> }, prompt = body.messages[0].content;
    prompts.push(prompt); active++; peak = Math.max(peak, active);
    try {
      const { text = "", finish = "stop", status = 200, usage = { prompt_tokens: 20, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } }, hold } = answer(prompt);
      if (hold) await Promise.race([hold, new Promise(resolve => request.signal.addEventListener("abort", resolve, { once: true }))]);
      if (status !== 200) return Response.json({ error: { message: "refused" } }, { status });
      return Response.json({ model: body.model, service_tier: "default", choices: [{ message: { content: text }, finish_reason: finish }], ...(usage ? { usage } : {}) });
    } finally { active--; }
  } });
  const { budgetMicrousd = 1_000_000, key = "fixture-token" } = options;
  const client: Client = { ...createComparisonProviderClient({ credentials: key === null ? {} : { openai: key, anthropic: key }, transport: (_url, init) => fetch(upstream.url, init), provenance: "controlled-http-fixture" }), ...options.client };
  let server: Awaited<ReturnType<typeof createServer>>["server"], url = "";
  const open = async () => {
    ({ server } = await createServer(0, { comparisons: { client, budgets: { openai: budgetMicrousd, anthropic: budgetMicrousd } } }));
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };
  const shut = async () => { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); closeDb(); };
  await open();
  const call = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const response = await fetch(url + path, { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, data: text ? JSON.parse(text) as unknown : null };
  };
  const ok = async <T>(path: string, body?: unknown, method?: string): Promise<T> => {
    const { status, data } = await call(path, body, method);
    if (status >= 300) throw new Error(`${path} answered ${status}: ${JSON.stringify(data)}`);
    return data as T;
  };
  const poll = async <T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => {
    for (let i = 0; i < 400; i++) { const value = await read(); if (done(value)) return value; await Bun.sleep(20); }
    throw new Error("Timed out waiting for the daemon");
  };
  const daemon = {
    prompts, call, ok, poll, directory,
    get peak() { return peak; },
    get url() { return url; },
    answer(next: (prompt: string) => Answer) { answer = next; },
    async restart() { await shut(); await open(); },
    async stop() { await shut(); await upstream.stop(true); if (previous === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = previous; rmSync(directory, { recursive: true, force: true }); },
    prompt: (template: string, name = "Refund reply") => ok<PromptRevision>("/api/prompts", { operationKey: randomUUID(), name, template }),
    dataset: (cases: DatasetCaseDraft[]) => ok<DatasetRevision>("/api/evaluations/datasets/import", { format: "runphantom-evaluations/v1", name: "Support", cases }),
    request(prompt: PromptRevision, dataset: DatasetRevision, changes: Record<string, unknown> = {}) {
      return { promptId: prompt.id, revision: prompt.revision, datasetId: dataset.datasetId, version: dataset.version, datasetHash: dataset.hash,
        target: { provider: "openai", model: "gpt-4.1" }, options: { maxOutputTokens: 100, temperature: 0 }, variables: { question: { from: "input" } }, ...changes };
    },
    start: (body: Record<string, unknown>, changes: Record<string, unknown> = {}) => call("/api/evaluations/prompt-runs", { ...body, name: "Revision 1", operationKey: randomUUID(), maxCostUsd: 0.5, ...changes }),
    finished: (id: string) => poll(() => ok<PromptRunView>(`/api/evaluations/prompt-runs/${id}`), run => !["queued", "running"].includes(run.status)),
    experiment: (id: string) => poll(() => ok<Experiment>(`/api/evaluations/experiments/${id}`), item => item.status === "completed" || item.status === "cancelled"),
    async run(body: Record<string, unknown>, changes: Record<string, unknown> = {}) {
      const started = await daemon.start(body, changes);
      if (started.status !== 202) throw new Error(`The prompt run was refused: ${JSON.stringify(started.data)}`);
      const run = await daemon.finished((started.data as PromptRunView).id);
      return { run, experiment: run.experimentId ? await daemon.experiment(run.experimentId) : null };
    },
  };
  return daemon;
}
export type PromptDaemon = Awaited<ReturnType<typeof startPromptDaemon>>;
