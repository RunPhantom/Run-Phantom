import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { expect } from "./fixtures";
import type { DatasetRevision, Experiment, Rule, Snapshot } from "../../src/evaluations/protocol";

export const EVALUATION_INPUT = "Describe the result of this checkout.";
export const EVALUATION_RUNS = {
  baseline: "0000000000000000000000000000e001",
  rejected: "0000000000000000000000000000e002",
  repaired: "0000000000000000000000000000e003",
  missing: "0000000000000000000000000000e004",
  ambiguous: "0000000000000000000000000000e005",
  mismatch: "0000000000000000000000000000e006",
} as const;

type Attribute = { key: string; value: { stringValue: string } | { intValue: string } | { doubleValue: number } };
const text = (key: string, value: string): Attribute => ({ key, value: { stringValue: value } });
const integer = (key: string, value: number): Attribute => ({ key, value: { intValue: String(value) } });
const number = (key: string, value: number): Attribute => ({ key, value: { doubleValue: value } });

export function traceFixture(kind: keyof typeof EVALUATION_RUNS) {
  const traceId = EVALUATION_RUNS[kind];
  const suffix = traceId.slice(-8);
  const rootId = `${suffix}00000001`;
  const base = 1_780_000_000_000;
  const input = kind === "mismatch" ? "Describe a different customer refund." : EVALUATION_INPUT;
  const output = kind === "rejected" ? '{"status":"declined"}' : '{"status":"paid"}';
  const start = (offset: number) => String(BigInt(base + offset) * 1_000_000n);
  const meta = [text("ai.telemetry.metadata.runphantom.eventName", `Evaluation ${kind}`)];
  const span = (slot: number, name: string, attributes: Attribute[], begin: number, end: number, parentSpanId?: string) => ({
    traceId, spanId: `${suffix}${slot.toString(16).padStart(8, "0")}`, parentSpanId,
    name, kind: 1, startTimeUnixNano: start(begin), endTimeUnixNano: start(end),
    status: { code: 1 }, attributes: [...meta, ...attributes],
  });
  const usage = kind === "missing" ? [] : [
    integer("gen_ai.usage.input_tokens", kind === "repaired" ? 60 : 80),
    integer("gen_ai.usage.output_tokens", kind === "repaired" ? 15 : 20),
    number("gen_ai.usage.cost", kind === "repaired" ? 0.0007 : 0.001),
  ];
  const generation = (slot: number, response: string, begin: number, end: number) => span(slot, "model.generate", [
    text("ai.operationId", "ai.generateText"),
    text("ai.prompt", JSON.stringify({ messages: [{ role: "user", content: input }] })),
    text("ai.response.text", response),
    text("gen_ai.request.model", "requested-model"),
    text("gen_ai.response.model", "captured-response-model"),
    text("gen_ai.provider.name", "openai"),
    ...usage,
  ], begin, end, rootId);
  const spans = [
    span(1, `Evaluation ${kind}`, [
      text("runphantom.span.kind", "agent_root"), text("runphantom.input", input),
      ...(kind === "ambiguous" ? [] : [text("runphantom.output", output)]),
    ], 0, 1000),
    span(2, "validate_cart", [text("ai.operationId", "ai.toolCall"), text("ai.toolCall.name", "validate_cart")], 10, 30, rootId),
    span(3, "submit_order", [text("ai.operationId", "ai.toolCall"), text("ai.toolCall.name", "submit_order")], 40, 80, rootId),
    generation(4, kind === "ambiguous" ? "First parallel response" : output, 100, 800),
    ...(kind === "ambiguous" ? [generation(5, "Second parallel response", 120, 850)] : []),
  ];
  return { resourceSpans: [{ scopeSpans: [{ spans }] }] };
}

export async function seedEvaluationRuns(request: APIRequestContext, daemon: string): Promise<void> {
  for (const kind of Object.keys(EVALUATION_RUNS) as Array<keyof typeof EVALUATION_RUNS>) {
    const response = await request.post(`${daemon}/v1/traces`, { data: traceFixture(kind) });
    expect(response.ok(), `Ingest synthetic ${kind} trace`).toBe(true);
  }
}

export async function snapshot(request: APIRequestContext, daemon: string, runId: string): Promise<Snapshot> {
  const response = await request.get(`${daemon}/api/evaluations/runs/${runId}/snapshot`);
  expect(response.ok(), `Read captured evaluation snapshot (HTTP ${response.status()})`).toBe(true);
  return response.json() as Promise<Snapshot>;
}

export async function createEvaluationDataset(request: APIRequestContext, daemon: string, rules: Rule[], name = "Checkout reference"): Promise<DatasetRevision> {
  const created = await request.post(`${daemon}/api/evaluations/datasets`, { data: { name } });
  expect(created.status()).toBe(201);
  const initial = await created.json() as DatasetRevision;
  const revised = await request.put(`${daemon}/api/evaluations/datasets/${initial.datasetId}`, { data: {
    expectedVersion: initial.version,
    cases: [{ name: "Checkout result", sourceRunId: EVALUATION_RUNS.baseline, rules }],
  } });
  expect(revised.status()).toBe(201);
  return revised.json() as Promise<DatasetRevision>;
}

export async function startEvaluation(request: APIRequestContext, daemon: string, revision: DatasetRevision, runId: string, name: string): Promise<Experiment> {
  const response = await request.post(`${daemon}/api/evaluations/experiments`, { data: {
    datasetId: revision.datasetId, version: revision.version, name,
    assignments: revision.cases.map((entry) => ({ caseId: entry.id, runId })),
  } });
  expect(response.status(), "Evaluation accepts a fully assigned frozen experiment").toBe(202);
  const started = await response.json() as Experiment;
  let completed = started;
  await expect.poll(async () => {
    const status = await request.get(`${daemon}/api/evaluations/experiments/${started.id}`);
    expect(status.ok()).toBe(true);
    completed = await status.json() as Experiment;
    return completed.status;
  }, { timeout: 15_000 }).toBe("completed");
  return completed;
}

// setInputFiles() ignores `disabled`, and the panel drops files that arrive before its capabilities load, which left
// "Import reports" disabled for good on hosted Windows runners.
export async function chooseReportFiles(scope: Page | Locator, files: Parameters<Locator["setInputFiles"]>[0]): Promise<void> {
  const input = scope.getByLabel("Report files", { exact: true });
  await expect(input).toBeEnabled();
  await input.setInputFiles(files);
}

export const caseEditor = (page: Page) => page.getByRole("form", { name: /^(New|Edit) case$/ });
/** Adds a check by the words it has in the picker and returns its row, open for editing. */
export async function addCheck(page: Page, label: string): Promise<Locator> {
  const rows = caseEditor(page).getByRole("group", { name: /^Check \d$/ }), before = await rows.count();
  await caseEditor(page).getByRole("button", { name: "Add check", exact: true }).click();
  await page.getByRole("dialog", { name: "Add a check" }).getByRole("button", { name: label }).click();
  await expect(rows).toHaveCount(before + 1);
  return caseEditor(page).getByRole("group", { name: `Check ${before + 1}`, exact: true });
}
export async function saveCase(page: Page, dataset: string, version: number): Promise<void> {
  await caseEditor(page).getByRole("button", { name: "Save case", exact: true }).click();
  await expect(page.getByText(`Saved in ${dataset}, revision ${version}.`)).toBeVisible();
}
/** Opens every choice for captured runs, without a comparison, so the result page follows. */
export async function reviewRuns(page: Page, name?: string): Promise<Locator> {
  const dialog = page.getByRole("dialog", { name: "Run and compare" }), review = dialog.locator("details").filter({ hasText: "Review choices" });
  if (name !== undefined) await dialog.getByRole("textbox", { name: "Experiment name", exact: true }).fill(name);
  await dialog.getByRole("combobox", { name: "Compare with", exact: true }).selectOption("");
  await expect(dialog.getByRole("button", { name: "Refresh matches", includeHidden: true })).toBeEnabled();
  if (!await review.evaluate(element => (element as HTMLDetailsElement).open)) await review.locator("summary").first().click();
  return dialog;
}
