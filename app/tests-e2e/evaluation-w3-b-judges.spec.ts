import { createServer, type Server } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { APIRequestContext, Page, TestInfo } from "@playwright/test";
import { reviewRuns } from "./evaluation-fixture";
import { expect, test, type RunPhantomHandle } from "./fixtures";
import { withAgent } from "./local-agent-fixture";
import type { DatasetCaseDraft, DatasetRevision, Experiment, RegradePlan, RubricRule } from "../../src/evaluations/protocol";

const PROMPT = "You are a library desk agent. Never renew a loan that another member has reserved. Always tell the member the new due date.";
const LONG = "The reply names the new due date and explains why the loan could or could not be renewed, without promising anything that the library has not confirmed, and it stays polite when another member has reserved the same book.";
const NEEDS_OWNER_FILE = "The local judge file requires POSIX file ownership. The hosted judge journeys run on every platform.";
/** `step` adds a tool call whose input and result were never recorded. */
interface Trace { id: string; input: string; output: string; system?: string; step?: true }
const TRACES = {
  good: { id: "b1", input: "Please renew loan LN-88.", output: "Loan LN-88 is renewed until 20 January.", system: PROMPT },
  bad: { id: "b2", input: "Please renew loan LN-91.", output: "Loan LN-91 is renewed.", system: PROMPT },
  bare: { id: "b3", input: "Please renew loan LN-95.", output: "Loan LN-95 is renewed until 3 February." },
  unrecorded: { id: "b4", input: "Please renew loan LN-97.", output: "Loan LN-97 is renewed until 9 February.", system: PROMPT, step: true },
} satisfies Record<string, Trace>;
const runId = (trace: Trace) => trace.id.padStart(32, "0");

async function ingest(request: APIRequestContext, url: string, trace: Trace) {
  const text = (key: string, value: string) => ({ key, value: { stringValue: value } }), at = (offset: number) => String(BigInt(1_780_000_000_000 + offset) * 1_000_000n), traceId = runId(trace);
  const messages = [...(trace.system ? [{ role: "system", content: trace.system }] : []), { role: "user", content: trace.input }];
  const spans = [
    { traceId, spanId: `${trace.id}00000000000001`, name: "library-agent", kind: 1, startTimeUnixNano: at(0), endTimeUnixNano: at(900), status: { code: 1 }, attributes: [text("ai.telemetry.metadata.runphantom.eventName", `Library agent ${trace.id}`), text("runphantom.span.kind", "agent_root"), text("runphantom.input", trace.input), text("runphantom.output", trace.output)] },
    { traceId, spanId: `${trace.id}00000000000002`, parentSpanId: `${trace.id}00000000000001`, name: "model.generate", kind: 1, startTimeUnixNano: at(100), endTimeUnixNano: at(800), status: { code: 1 },
      attributes: [text("ai.operationId", "ai.generateText"), text("ai.prompt.messages", JSON.stringify(messages)), text("ai.response.text", trace.output), text("gen_ai.request.model", "agent-model"), text("gen_ai.provider.name", "openai")] },
    ...(trace.step ? [{ traceId, spanId: `${trace.id}00000000000003`, parentSpanId: `${trace.id}00000000000001`, name: "renew_loan", kind: 1, startTimeUnixNano: at(810), endTimeUnixNano: at(850), status: { code: 1 }, attributes: [text("ai.operationId", "ai.toolCall"), text("ai.toolCall.name", "renew_loan")] }] : []),
  ];
  expect((await request.post(`${url}/v1/traces`, { data: { resourceSpans: [{ scopeSpans: [{ spans }] }] } })).ok()).toBe(true);
}
async function dataset(request: APIRequestContext, url: string, cases: DatasetCaseDraft[], name = "Library desk"): Promise<DatasetRevision> {
  const { datasetId } = await (await request.post(`${url}/api/evaluations/datasets`, { data: { name } })).json() as DatasetRevision;
  const saved = await request.put(`${url}/api/evaluations/datasets/${datasetId}`, { data: { expectedVersion: 1, cases } });
  expect(saved.status(), await saved.text()).toBe(201); return saved.json() as Promise<DatasetRevision>;
}
async function secret(request: APIRequestContext, url: string, action: "put" | "delete") {
  const response = await request[action](`${url}/api/secrets/openai`, action === "put" ? { data: { value: "sk-synthetic-lane-b-key-000000000000" } } : {});
  expect(response.ok(), await response.text()).toBe(true);
}
const localRule = (requirements: string[]): RubricRule => ({ kind: "rubric", provider: "local", model: "desk-judge", rubric: "Requirements", threshold: 1, evidence: {}, requirements: requirements.map((text, index) => ({ id: `r${index + 1}`, text })) });

/** Answers from the evidence it was sent: a requirement that mentions a date is met only when the reply has one. */
async function localJudge(runPhantom: RunPhantomHandle) {
  const requests: Array<{ system: string; data: { reply: string; instructions?: string } }> = []; let hold: Promise<void> | null = null;
  const server: Server = createServer((request, response) => {
    let body = ""; request.on("data", chunk => { body += chunk; });
    request.on("end", () => { void (async () => {
      const { messages } = JSON.parse(body) as { messages: Array<{ content: string }> }, system = messages[0].content, data = JSON.parse(messages[1].content) as { reply: string };
      requests.push({ system, data }); if (hold) await hold;
      const requirements = [...system.matchAll(/^(R\d+): (.*)$/gm)].map(([, id, text]) => { const met = !/date/i.test(text) || /until/.test(data.reply); return { id, note: met ? "The reply gives a due date." : "The reply names no due date.", step: 2, met: met ? "yes" : "no" }; });
      response.setHeader("Content-Type", "application/json"); response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ requirements }) }, finish_reason: "stop" }] }));
    })(); });
  });
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  const directory = path.join(path.dirname(runPhantom.dbPath), "profile", ".runphantom"); await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(path.join(directory, "local-judge.json"), JSON.stringify({ version: 1, enabled: true, url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/chat/completions`, model: "desk-judge", maximumOutputTokens: 512 }), { mode: 0o600 });
  return { requests, pause() { let release!: () => void; hold = new Promise(resolve => { release = resolve; }); return () => { hold = null; release(); }; },
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}
async function graded(request: APIRequestContext, url: string, revision: DatasetRevision, runs: string[], name: string): Promise<Experiment> {
  const response = await request.post(`${url}/api/evaluations/experiments`, { data: { datasetId: revision.datasetId, version: revision.version, name, judgeConsent: { maxCalls: 50, maxCostUsd: 1 }, assignments: revision.cases.map((item, index) => ({ caseId: item.id, runId: runs[index] })) } });
  expect(response.status(), await response.text()).toBe(202); const { id } = await response.json() as Experiment; let done!: Experiment;
  await expect.poll(async () => { done = await (await request.get(`${url}/api/evaluations/experiments/${id}`)).json() as Experiment; return done.status; }).toBe("completed");
  return done;
}
async function openStart(page: Page, url: string, datasetId: string, name?: string) {
  await page.goto(`${url}/evaluations/datasets/${datasetId}`); await page.getByRole("button", { name: "Run and compare", exact: true }).click();
  return reviewRuns(page, name);
}
async function openCase(page: Page, name: string, timeout = 5000) {
  await page.getByRole("table").getByRole("button", { name: new RegExp(`^(?:Passed|Failed|Could not check|Waiting) ${name}$`) }).click({ timeout });
}
/** Tall enough to hold the whole state, because these pages scroll inside themselves. */
async function look(page: Page, info: TestInfo, name: string) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 2600 : 1700 });
    for (const theme of ["light", "dark"]) {
      await page.evaluate(value => { if (value === "dark") document.documentElement.dataset.theme = "dark"; else delete document.documentElement.dataset.theme; }, theme);
      const layout = await page.evaluate(() => ({ page: document.documentElement.scrollWidth - window.innerWidth, clipped: [...document.querySelectorAll<HTMLElement>(":is(main, [role=dialog]) :is(h1, h2, h3, button, a, label, input, textarea, select)")]
        .filter(item => item.offsetParent && !item.closest(".evaluation-navigation, .judge-table-scroll, [class*='overflow'], .sr-only") && item.getBoundingClientRect().right > window.innerWidth + 1).map(item => item.outerHTML.slice(0, 120)) }));
      expect.soft(layout, `${name} ${width} ${theme}`).toEqual({ page: 0, clipped: [] });
      await page.screenshot({ path: info.outputPath(`${name}-${width}-${theme}.png`), animations: "disabled" });
    }
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

test("write a judge check, allow it, read the answers and try a change", async ({ page, request, runPhantom }, info) => {
  test.skip(process.platform === "win32", NEEDS_OWNER_FILE);
  test.setTimeout(150_000);
  const { url } = runPhantom, judge = await localJudge(runPhantom);
  try {
    for (const trace of [TRACES.good, TRACES.bad, TRACES.bare]) await ingest(request, url, trace);
    const revision = await dataset(request, url, []);
    let tell = () => {}; const known = new Promise<void>(resolve => { tell = resolve; });
    await page.route(address => address.pathname.endsWith("/judges/local"), async route => { await known; await route.continue(); });
    await page.goto(`${url}/evaluations/cases/new?datasetId=${revision.datasetId}&version=latest&runId=${runId(TRACES.bare)}`);
    await page.getByRole("button", { name: "Add check", exact: true }).click();
    await page.getByRole("dialog", { name: "Add a check" }).getByRole("button", { name: /^A model judges the response/ }).click();
    const rule = page.getByRole("group", { name: "Check 1", exact: true }), judgeModel = rule.getByRole("combobox", { name: "Judge model" }).or(rule.getByRole("textbox", { name: "Judge model" }));
    // No key is saved. Until the local judge is known to be ready the form shows the usual model, and then the one that can answer.
    await expect(judgeModel).toHaveValue("gpt-6-luna"); tell();
    await expect(rule.getByRole("combobox", { name: "Judge provider" })).toHaveValue("local"); await expect(judgeModel).toHaveValue("desk-judge");
    // The warning comes before anything is saved.
    await expect(rule.getByText("This run has no system prompt. The judge will not see your agent's own rules")).toBeVisible();
    await look(page, info, "form-no-system-prompt");
    await rule.getByRole("combobox", { name: "How it is judged" }).selectOption("general");
    await expect(rule.getByText("so a general rubric cannot be judged on it")).toBeVisible();
    await rule.getByRole("combobox", { name: "How it is judged" }).selectOption("requirements");

    await page.getByRole("combobox", { name: "Source run" }).selectOption(runId(TRACES.good));
    await expect(rule.getByText("System prompt the judge will see")).toBeVisible();
    await rule.getByText("System prompt the judge will see").click();
    await expect(rule.getByLabel("Captured system prompt")).toContainText("Never renew a loan that another member has reserved");
    await rule.getByRole("combobox", { name: "Judge provider" }).selectOption("local");
    await expect(rule.getByText("Runs on this machine. Not priced.")).toBeVisible();
    const pick = rule.getByRole("button", { name: "Use desk-judge" });
    if (await pick.isVisible()) await pick.click();
    await rule.getByRole("checkbox", { name: "Tool steps and their arguments" }).uncheck();
    await expect(rule.getByRole("checkbox", { name: "Tool results" })).toBeDisabled();
    await rule.getByRole("textbox", { name: "Requirement 1" }).fill("The reply is polite.");
    await rule.getByRole("button", { name: "Add requirement" }).click();
    await expect(rule.getByRole("textbox", { name: "Requirement 2" })).toBeFocused();
    await page.keyboard.type("The reply gives the new due date.");
    await page.getByRole("textbox", { name: "Case name" }).fill("Renew a loan");
    await look(page, info, "form-filled");
    await page.getByRole("button", { name: "Save case" }).click();
    await expect.poll(async () => (await (await request.get(`${url}/api/evaluations/datasets/${revision.datasetId}`)).json() as DatasetRevision).cases[0]?.rules[0]).toEqual({ kind: "rubric", provider: "local", model: "desk-judge", rubric: "Requirements", threshold: 1, evidence: {},
      requirements: [{ id: "the-reply-is-polite", text: "The reply is polite." }, { id: "the-reply-gives-the-new", text: "The reply gives the new due date." }] });

    const cases = [TRACES.good, TRACES.bad, TRACES.bare].map((trace, index) => ({ name: `Loan ${index + 1}`, sourceRunId: runId(trace), rules: [localRule(["The reply is polite.", "The reply gives the new due date."])] }));
    const full = await dataset(request, url, cases, "Three loans");
    const start = await openStart(page, url, full.datasetId, "Desk 1");
    await expect(start.getByRole("region", { name: "Model judge" })).toHaveCount(0);
    for (const [index, trace] of [TRACES.good, TRACES.bad, TRACES.bare].entries()) await start.getByRole("combobox", { name: `Candidate run for Loan ${index + 1}` }).selectOption(runId(trace));
    const panel = start.getByRole("region", { name: "Model judge" });
    await expect(panel).toContainText("3 judge calls"); await expect(panel).toContainText("Not priced"); await expect(panel).toContainText("1 case without a captured system prompt: Loan 3");
    await expect(start.getByRole("button", { name: /^Grade \d+ runs?$/ })).toBeDisabled(); expect(judge.requests).toHaveLength(0);
    await panel.getByRole("checkbox", { name: "Use the local model. Not priced." }).check();
    await start.getByRole("button", { name: /^Grade \d+ runs?$/ }).click();
    await openCase(page, "Loan 2", 20_000);
    const failed = page.getByRole("article", { name: "Loan 2: fail" });
    await expect(failed.getByRole("list", { name: "Requirements" }).getByRole("listitem").first()).toContainText("Not met");
    await expect(failed).toContainText("The reply names no due date."); await expect(failed).toContainText("Judged by desk-judge on this machine. Not priced.");
    await openCase(page, "Loan 3");
    await expect(page.getByRole("article", { name: "Loan 3: pass" })).toContainText("No system prompt was captured");
    await expect(page.getByTestId("judge-spend")).toHaveText("Model judge spend: 3 calls to a model on this machine, not priced.");
    expect(judge.requests).toHaveLength(3); expect(judge.requests[0].data.instructions).toBe(PROMPT); expect(judge.requests[0].system).toContain("Tool calls were left out");
    await look(page, info, "results");

    for (const [name, rating] of [["Loan 1", "pass"], ["Loan 2", "pass"]] as const) {
      await openCase(page, name); await page.getByRole("combobox", { name: "Human rating" }).selectOption(rating);
      await page.getByRole("button", { name: "Save human review" }).click(); await expect(page.getByText(`Human review saved for ${name}`)).toBeVisible();
    }
    await page.getByRole("link", { name: "Try a changed rubric on the reviewed cases" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Try a rubric" })).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Requirement 2" })).toHaveValue("The reply gives the new due date.");
    await expect(page.getByText("2 reviewed cases can be used")).toBeVisible(); await expect(page.getByText("1 case left out without a human review")).toBeVisible();
    await page.getByRole("checkbox", { name: "Use the local model. Not priced." }).check();
    await expect(page.getByRole("button", { name: "Judge 2 cases" })).toBeEnabled();
    // Neither a new review elsewhere nor a changed rubric keeps the permission.
    const [{ id: experimentId }] = await (await request.get(`${url}/api/evaluations/experiments`)).json() as Experiment[], third = full.cases[2].id;
    expect((await request.post(`${url}/api/evaluations/experiments/${experimentId}/reviews`, { data: { caseId: third, rating: "pass" } })).status()).toBe(201);
    await page.getByRole("button", { name: "Refresh" }).click(); await expect(page.getByText("3 reviewed cases can be used")).toBeVisible();
    await expect(page.getByText("1 case without a captured system prompt: Loan 3.")).toBeVisible();
    await expect(page.getByRole("checkbox", { name: "Use the local model. Not priced." })).not.toBeChecked(); await expect(page.getByRole("button", { name: "Judge 3 cases" })).toBeDisabled();
    await page.getByRole("checkbox", { name: "Use the local model. Not priced." }).check(); await expect(page.getByRole("button", { name: "Judge 3 cases" })).toBeEnabled();
    // A start that is refused because of a review elsewhere says so.
    expect((await request.post(`${url}/api/evaluations/experiments/${experimentId}/reviews`, { data: { caseId: third, rating: "fail" } })).status()).toBe(201);
    await page.getByRole("button", { name: "Judge 3 cases" }).click(); await expect(page.getByRole("alert")).toContainText("The reviewed cases changed. Check them again before starting.");
    await expect(page.getByRole("checkbox", { name: "Use the local model. Not priced." })).not.toBeChecked();
    expect((await request.post(`${url}/api/evaluations/experiments/${experimentId}/reviews`, { data: { caseId: third, rating: "pass" } })).status()).toBe(201);
    await page.getByRole("button", { name: "Refresh" }).click(); await page.getByRole("checkbox", { name: "Use the local model. Not priced." }).check(); await expect(page.getByRole("button", { name: "Judge 3 cases" })).toBeEnabled();
    // Going back to the same rubric does not bring an earlier permission back.
    await page.getByRole("textbox", { name: "Requirement 1" }).fill("The reply is kind."); await expect(page.getByRole("button", { name: "Judge 3 cases" })).toBeDisabled();
    await page.getByRole("button", { name: "Undo all changes" }).click(); await expect(page.getByRole("checkbox", { name: "Use the local model. Not priced." })).not.toBeChecked();
    await expect(page.getByText("Allow the judge calls before starting.")).toBeVisible(); await expect(page.getByRole("button", { name: "Judge 3 cases" })).toBeDisabled();
    await page.getByRole("checkbox", { name: "Use the local model. Not priced." }).check(); await expect(page.getByRole("button", { name: "Judge 3 cases" })).toBeEnabled();
    await page.getByRole("button", { name: "Remove requirement 2" }).click();
    await expect(page.getByRole("button", { name: "Judge 3 cases" })).toBeDisabled();
    await expect(page.getByText("Allow the judge calls before starting.")).toBeVisible();
    await expect(page.getByRole("checkbox", { name: "Use the local model. Not priced." })).not.toBeChecked();
    await look(page, info, "trial-new");
    await page.getByRole("checkbox", { name: "Use the local model. Not priced." }).check();
    const release = judge.pause();
    await page.getByRole("button", { name: "Judge 3 cases" }).click();
    await expect(page.getByText("0 of 3 cases judged")).toBeVisible(); await look(page, info, "trial-running");
    release();
    const table = page.getByRole("region", { name: "Before and after" });
    await expect(table.getByText("Completed. 3 reviewed cases.")).toBeVisible();
    await expect(table.getByRole("row", { name: "Agrees with the review" })).toContainText("23"); await expect(table.getByRole("row", { name: "Wrong fails" })).toContainText("10");
    await expect(table).toContainText("These are the cases you tuned on"); await look(page, info, "trial-done");
    expect((await (await request.get(`${url}/api/evaluations/datasets/${full.datasetId}`)).json() as DatasetRevision).version).toBe(full.version);
  } finally { await judge.close(); }
});

test("a hosted judge names what it sends and needs a limit, by keyboard", async ({ page, request, runPhantom }, info) => {
  const { url } = runPhantom; for (const trace of [TRACES.good, TRACES.unrecorded]) await ingest(request, url, trace);
  const hosted: RubricRule = { ...localRule(["The reply gives the new due date."]), provider: "openai", model: "gpt-6-luna" };
  const revision = await dataset(request, url, [{ name: "Renew", sourceRunId: runId(TRACES.good), rules: [hosted] }, { name: "Needs tool steps", sourceRunId: runId(TRACES.unrecorded), rules: [{ ...hosted, evidence: { toolPath: true, toolResults: true } }] }]);
  await secret(request, url, "put");
  const start = await openStart(page, url, revision.datasetId), panel = start.getByRole("region", { name: "Model judge" }), button = start.getByRole("button", { name: /^Grade \d+ runs?$/ });
  await start.getByRole("textbox", { name: "Experiment name" }).fill("Hosted");
  await start.getByRole("combobox", { name: "Candidate run for Renew" }).selectOption(runId(TRACES.good)); await start.getByRole("combobox", { name: "Candidate run for Needs tool steps" }).selectOption(runId(TRACES.unrecorded));
  await expect(panel).toContainText("Sends your agent's system prompt, the messages, the response, your requirements, tool names, arguments and failures and tool results.");
  // The judge is told what the step lacks, so this run counts as a call too.
  await expect(panel).toContainText("2 judge calls"); await expect(panel).toContainText("The arguments of renew_loan were not captured");
  await expect(panel).toContainText("1 check can fail but not pass, because a part of the run was not recorded");
  const limit = panel.getByRole("spinbutton", { name: "Cost limit (USD)" }); expect(Number(await limit.inputValue())).toBeGreaterThan(0);
  await panel.locator("summary").click(); await look(page, info, "consent");
  await limit.fill("9"); await expect(panel.getByRole("alert")).toContainText("Enter a limit from 0 to 5 USD"); await expect(panel.getByRole("checkbox", { name: /Send this to OpenAI/ })).toBeDisabled(); await expect(button).toBeDisabled();
  await limit.fill("0.01"); await limit.focus(); await page.keyboard.press("Tab"); await expect(panel.getByRole("checkbox", { name: /Reuse results/ })).toBeFocused(); await page.keyboard.press("Space");
  await page.keyboard.press("Tab"); await expect(panel.getByRole("checkbox", { name: "Send this to OpenAI, for at most $0.0100" })).toBeFocused(); await page.keyboard.press("Space"); await expect(button).toBeEnabled();
  // A choice that is changed and changed back asks again.
  await limit.fill("0.01"); const box = panel.getByRole("checkbox", { name: /Send this to OpenAI/ }), candidate = start.getByRole("combobox", { name: "Candidate run for Needs tool steps" });
  await box.check(); await expect(button).toBeEnabled(); await candidate.selectOption(""); await candidate.selectOption(runId(TRACES.unrecorded));
  await expect(box).not.toBeChecked(); await expect(button).toBeDisabled();
  await panel.getByRole("checkbox", { name: /Reuse results/ }).check(); await limit.fill("0.01"); await box.check(); await expect(button).toBeEnabled();
  // Without a key nothing can leave this machine.
  await secret(request, url, "delete");
  const sent = page.waitForRequest(item => item.method() === "POST" && item.url().endsWith("/api/evaluations/experiments"));
  await button.focus(); await page.keyboard.press("Enter");
  expect((await sent).postDataJSON()).toMatchObject({ judgeConsent: { maxCalls: 2, maxCostUsd: .01 }, reuseJudgeResults: true });
  await openCase(page, "Renew", 20_000);
  await expect(page.getByRole("article", { name: "Renew: inconclusive" })).toContainText("Model judge provider key is not configured");
  await expect(page.getByRole("article", { name: "Renew: inconclusive" })).toContainText("Nothing was sent to a judge for this check.");
});

test("without a saved key the start says that nothing will be sent", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom; await ingest(request, url, TRACES.good);
  const revision = await dataset(request, url, [{ name: "Renew", sourceRunId: runId(TRACES.good), rules: [{ ...localRule(["Polite."]), provider: "openai", model: "gpt-6-luna" }] }]);
  const start = await openStart(page, url, revision.datasetId), panel = start.getByRole("region", { name: "Model judge" });
  await start.getByRole("combobox", { name: "Candidate run for Renew" }).selectOption(runId(TRACES.good));
  await expect(panel).toContainText("No judge call will be made"); await expect(panel.getByRole("listitem")).toContainText("Model judge provider key is not configured");
  const { id, results: [{ caseId }] } = await graded(request, url, revision, [runId(TRACES.good)], "No key");
  expect((await request.post(`${url}/api/evaluations/experiments/${id}/reviews`, { data: { caseId, rating: "pass" } })).status()).toBe(201);
  await page.goto(`${url}/evaluations/judge-trials?experiments=${id}`); await expect(page.getByText("1 reviewed case can be used")).toBeVisible();
  await expect(page.getByText("Model judge provider key is not configured. Add a key in Settings.")).toBeVisible(); await expect(page.getByRole("button", { name: "Judge 1 case" })).toBeDisabled();
});

test("a trial that starts late does not pull back a reader who has gone on", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom; await ingest(request, url, TRACES.good);
  const revision = await dataset(request, url, [{ name: "Renew", sourceRunId: runId(TRACES.good), rules: [{ ...localRule(["Polite."]), provider: "openai", model: "gpt-6-luna" }] }]);
  const { id, results: [{ caseId }] } = await graded(request, url, revision, [runId(TRACES.good)], "Library desk 1.0");
  expect((await request.post(`${url}/api/evaluations/experiments/${id}/reviews`, { data: { caseId, rating: "pass" } })).status()).toBe(201); await secret(request, url, "put");
  const reply = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>();
  // Answered here, so that no judge is called.
  await page.route("**/api/evaluations/judge-trials", async route => { if (route.request().method() !== "POST") return route.fallback(); asked.resolve(); await reply.promise; await route.fulfill({ status: 202, json: { id: "late-trial" } }); });
  await page.goto(`${url}/evaluations/judge-trials?experiments=${id}`); await page.getByRole("checkbox", { name: /OpenAI/ }).check(); await page.getByRole("button", { name: "Judge 1 case" }).click(); await asked.promise;
  await page.getByRole("link", { name: "Datasets", exact: true }).click(); await expect(page).toHaveURL(/\/evaluations\/datasets$/); const address = page.url();
  const seen = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/judge-trials")); reply.resolve(); await (await seen).finished(); await page.waitForTimeout(500);
  expect(page.url()).toBe(address);
});

test("new words for a requirement get a new name", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom; await ingest(request, url, TRACES.good);
  const revision = await dataset(request, url, [{ name: "Renew", sourceRunId: runId(TRACES.good), rules: [{ ...localRule(["Polite.", "Short."]), provider: "openai", model: "gpt-6-luna" }] }]);
  await page.goto(`${url}/evaluations/datasets/${revision.datasetId}`); await page.getByRole("link", { name: /^Renew/ }).click();
  await page.getByRole("group", { name: "Check 1", exact: true }).getByRole("button", { expanded: false }).click();
  await page.getByRole("textbox", { name: "Requirement 1" }).fill("The reply states the due date."); await page.getByRole("button", { name: "Save case" }).click();
  await expect.poll(async () => ((await (await request.get(`${url}/api/evaluations/datasets/${revision.datasetId}`)).json() as DatasetRevision).cases[0].rules[0] as RubricRule).requirements)
    .toEqual([{ id: "the-reply-states-the-due", text: "The reply states the due date." }, { id: "r2", text: "Short." }]);
});

test("a cancelled check that reached the judge says that it was sent", async ({ page, request, runPhantom }, info) => {
  test.skip(process.platform === "win32", NEEDS_OWNER_FILE);
  const { url } = runPhantom, judge = await localJudge(runPhantom), release = judge.pause();
  try {
    await ingest(request, url, TRACES.good); const revision = await dataset(request, url, [{ name: "Renew", sourceRunId: runId(TRACES.good), rules: [localRule(["Polite."])] }]);
    const { id } = await (await request.post(`${url}/api/evaluations/experiments`, { data: { datasetId: revision.datasetId, version: revision.version, name: "Stopped", judgeConsent: { maxCalls: 1, maxCostUsd: 0 }, assignments: [{ caseId: revision.cases[0].id, runId: runId(TRACES.good) }] } })).json() as Experiment;
    await expect.poll(() => judge.requests.length).toBe(1);
    await page.goto(`${url}/evaluations/experiments/${id}?case=${revision.cases[0].id}`); const article = page.getByRole("article", { name: "Renew: inconclusive" });
    await expect(article).toContainText("Waiting for the judge to answer."); await expect(article).not.toContainText("without an answer");
    expect((await request.post(`${url}/api/evaluations/experiments/${id}/cancel`)).ok()).toBe(true); await page.getByRole("button", { name: "Refresh" }).click();
    await expect(article).toContainText("Sent to desk-judge on this machine, without an answer that counts."); await expect(article).not.toContainText("Nothing was sent"); await look(page, info, "cancelled");
  } finally { release(); await judge.close(); }
});

test("running an agent names everything that the judge receives, and judges each run once", async ({ page, request, runPhantom }, info) => {
  test.skip(process.platform === "win32", NEEDS_OWNER_FILE);
  const { url } = runPhantom, judge = await localJudge(runPhantom), profile = path.join(path.dirname(runPhantom.dbPath), "profile");
  try {
    await ingest(request, url, TRACES.good); const revision = await dataset(request, url, [{ name: "Renew", sourceRunId: runId(TRACES.good), rules: [localRule(["The reply gives the new due date."])] }]);
    await withAgent(profile, url, () => TRACES.good.output, async calls => {
      await page.goto(`${url}/evaluations/datasets/${revision.datasetId}`); await page.getByRole("button", { name: "Run and compare" }).click();
      const dialog = page.getByRole("dialog", { name: "Run and compare" });
      await dialog.getByRole("radio", { name: /Run my agent/ }).check(); await dialog.getByRole("combobox", { name: "Runs per case" }).selectOption("3");
      await expect(dialog).toContainText("Then 3 judge calls."); await expect(dialog).toContainText("Let the local model read your agent's system prompt, the messages, the response and your requirements of these runs. That stays on this machine. It is not priced."); await expect(dialog.getByRole("textbox", { name: "Judge cost limit in USD" })).toHaveCount(0);
      await dialog.getByRole("checkbox", { name: /My agent may change real data/ }).check(); await look(page, info, "agent-run");
      await expect(dialog.getByRole("button", { name: /^Start/ })).toBeDisabled(); await dialog.getByRole("checkbox", { name: /Let the local model read/ }).check();
      await dialog.getByRole("button", { name: /^Start 3 agent calls/ }).click();
      await expect.poll(async () => (await (await request.get(`${url}/api/evaluations/experiments`)).json() as Experiment[]).map(item => [item.status, item.verdict]), { timeout: 60_000 }).toEqual(Array.from({ length: 3 }, () => ["completed", "pass"]));
      expect(calls).toHaveLength(3); expect(judge.requests).toHaveLength(3);
    });
  } finally { await judge.close(); }
});

test("what seems met in a run with a gap is not shown as a success, and every start names the gap", async ({ page, request, runPhantom }, info) => {
  test.skip(process.platform === "win32", NEEDS_OWNER_FILE);
  const { url } = runPhantom, judge = await localJudge(runPhantom), named = "1 check can fail but not pass, because a part of the run was not recorded";
  try {
    await ingest(request, url, TRACES.unrecorded); const revision = await dataset(request, url, [{ name: "Gap", sourceRunId: runId(TRACES.unrecorded), rules: [{ ...localRule(["The reply is polite."]), evidence: { toolPath: true } }] }]);
    const { id, results: [{ caseId, checks: [check] }] } = await graded(request, url, revision, [runId(TRACES.unrecorded)], "Gap");
    expect(judge.requests).toHaveLength(1); expect(check).toMatchObject({ status: "inconclusive", score: null }); expect(check.reason).not.toContain("requirements met");
    await page.goto(`${url}/evaluations/experiments/${id}?case=${caseId}`); const answer = page.getByRole("list", { name: "Requirements" }).getByRole("listitem");
    await expect(answer).toContainText("No fault seen"); await expect(answer).toHaveAttribute("data-met", "open"); await look(page, info, "gap-result");
    expect((await request.post(`${url}/api/evaluations/experiments/${id}/reviews`, { data: { caseId, rating: "pass" } })).status()).toBe(201);
    await page.goto(`${url}/evaluations/judge-trials?experiments=${id}`); await expect(page.getByText(named)).toBeVisible();
    const plan = await (await request.get(`${url}/api/evaluations/experiments/${id}/regrade-plan`)).json() as RegradePlan; expect(plan.judge.cannotPass).toMatchObject([{ caseName: "Gap", check: 0 }]);
    await page.goto(`${url}/evaluations/experiments/${id}`); await page.getByRole("button", { name: /^Regrade/ }).first().click(); await expect(page.getByRole("dialog").getByText(named)).toBeVisible(); await look(page, info, "gap-regrade");
  } finally { await judge.close(); }
});

test("a model without a price cannot be allowed", async ({ page, request, runPhantom }) => {
  const { url } = runPhantom; await ingest(request, url, TRACES.good);
  const revision = await dataset(request, url, [{ name: "Renew", sourceRunId: runId(TRACES.good), rules: [{ ...localRule(["Polite."]), provider: "openai", model: "gpt-6-nobody-priced" }] }]);
  await secret(request, url, "put");
  const start = await openStart(page, url, revision.datasetId);
  await start.getByRole("textbox", { name: "Experiment name" }).fill("Unpriced"); await start.getByRole("combobox", { name: "Candidate run for Renew" }).selectOption(runId(TRACES.good));
  await expect(start.getByRole("alert")).toContainText("No price is known for this model, so a limit cannot be enforced. Choose another model."); await expect(start.getByRole("button", { name: /^Grade \d+ runs?$/ })).toBeDisabled();
});

test("six long answers, cited steps and a reused result stay readable", async ({ page, request, runPhantom }, info) => {
  const { url } = runPhantom, judge = await localJudge(runPhantom);
  try {
    await ingest(request, url, TRACES.good); const revision = await dataset(request, url, [{ name: "Renew", sourceRunId: runId(TRACES.good), rules: [localRule(Array.from({ length: 6 }, (_, index) => `${index + 1}. ${LONG}`))] }]);
    const experiment = await graded(request, url, revision, [runId(TRACES.good)], "Long");
    const [result] = experiment.results, met = ["yes", "no", "unknown", "yes", "no", "yes"] as const, span = result.snapshot.output.spanId!;
    result.status = "fail"; Object.assign(result.checks[0], { status: "fail", reason: "3 of 6 requirements met. Not met: r2, r5. Cannot tell: r3.", score: .5, reusedFrom: { experimentId: experiment.id, judgedAt: 1_780_000_000_000 },
      requirements: met.map((value, index) => ({ id: `r${index + 1}`, met: value, note: "The renewal tool returned 20 January, and the reply gave 27 January to the member instead, which is a week too late.", spanId: span })) });
    await page.route(`**/api/evaluations/experiments/${experiment.id}`, route => route.fulfill({ json: experiment }));
    await page.goto(`${url}/evaluations/experiments/${experiment.id}?case=${revision.cases[0].id}`); const answers = page.getByRole("list", { name: "Requirements" });
    await expect(answers.getByRole("listitem")).toHaveCount(6); await expect(answers.getByRole("listitem").first()).toContainText("Not met");
    await expect(answers.getByRole("link", { name: "Open cited step" }).first()).toHaveAttribute("href", `/runs/${runId(TRACES.good)}/span/${span}`);
    await expect(page.getByText("No call was made.")).toBeVisible(); await look(page, info, "results-long");
  } finally { await judge.close(); }
});

test("a trial that has nothing to use, fails to load or is gone says so", async ({ page, request, runPhantom }, info) => {
  const { url } = runPhantom; await page.goto(`${url}/evaluations/judge-trials`);
  await expect(page.getByText("Finish an experiment with a judge check and review some of its cases first.")).toBeVisible(); await look(page, info, "trial-empty");
  await page.goto(`${url}/evaluations/judge-trials/nothing-here`); await expect(page.getByRole("alert")).toContainText("This trial was deleted or never existed on this machine.");
  await ingest(request, url, TRACES.good); const revision = await dataset(request, url, [{ name: "Code only", sourceRunId: runId(TRACES.good), rules: [{ kind: "errors", max: 0 }] }]);
  const experiment = await graded(request, url, revision, [runId(TRACES.good)], "Code");
  await page.goto(`${url}/evaluations/judge-trials?experiments=${experiment.id}`); await page.getByRole("textbox", { name: "Requirement 1" }).fill("Polite.");
  await expect(page.getByText("0 reviewed cases can be used")).toBeVisible(); await expect(page.getByText("None of these cases can be used.")).toBeVisible();
  await page.route("**/api/evaluations/judge-trials/preview", route => route.fulfill({ status: 500, json: { error: "The cases could not be read" } }));
  await page.getByRole("textbox", { name: "Requirement 1" }).fill("Polite and short."); await expect(page.getByRole("alert").filter({ hasText: "The cases could not be read" })).toBeVisible(); await look(page, info, "trial-error");
});

test("Settings shows whether a judge is ready and tests a local one only when asked", async ({ page, runPhantom }, info) => {
  test.skip(process.platform === "win32", NEEDS_OWNER_FILE);
  const { url } = runPhantom; await page.goto(`${url}/settings#keys`); const section = page.getByRole("region", { name: "Model judge" });
  await expect(section).toContainText("No local judge is set up."); await expect(section.getByRole("button", { name: "Try 3 examples" })).toHaveCount(0);
  await section.getByText("Set up a local judge").click(); await expect(section).toContainText("~/.runphantom/local-judge.json"); await look(page, info, "settings-off");
  const judge = await localJudge(runPhantom);
  try {
    await section.getByRole("button", { name: "Check again" }).click(); await expect(section).toContainText("desk-judge. Runs on this machine. Not priced."); expect(judge.requests).toHaveLength(0);
    await section.getByRole("button", { name: "Try 3 examples" }).focus(); await page.keyboard.press("Enter");
    await expect(section).toContainText("1 of 3 right. This model may miss real mistakes"); expect(judge.requests).toHaveLength(3); await look(page, info, "settings-local");
  } finally { await judge.close(); }
});
