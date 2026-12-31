import { afterEach, beforeEach, expect, test } from "bun:test";
import { getDrizzleDb } from "../src/db";
import { ReviewJobs } from "../src/evaluations/run-review/jobs";
import { connectJudge } from "../src/evaluations/run-review/judge-link";
import { REVIEW_QUESTIONS } from "../src/evaluations/run-review/questions";
import { readAiReview } from "../src/evaluations/run-review/store";
import { createSpendLedger } from "../src/evaluations/spend";
import { RUNPHANTOM_SECRET_STORE_PATH_ENV } from "../src/secret-store";
import { captureScene, LATER, temporaryWorkspace } from "./helpers/run-review";

/** From the plan to the stored answer with the real judge and the real ledger. Only the network is a stand-in. */
const OPERATION = "0f8fad5b-d9cb-469f-a165-70867728950e", names = ["OPENAI_API_KEY", "RUNPHANTOM_OPENAI_API_KEY", RUNPHANTOM_SECRET_STORE_PATH_ENV], real = globalThis.fetch;
const previous = new Map(names.map(name => [name, process.env[name]]));
let close: () => void, bodies: string[];
beforeEach(() => {
  close = temporaryWorkspace(); bodies = [];
  for (const name of names) delete process.env[name];
  process.env.OPENAI_API_KEY = "synthetic-key"; process.env[RUNPHANTOM_SECRET_STORE_PATH_ENV] = "/nonexistent/secrets.json";
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body));
    const requirements = REVIEW_QUESTIONS.map(({ id }, index) => ({ id: `R${index + 1}`, note: "Seen.", met: id === "right-details" ? "no" : "yes", step: id === "right-details" ? 2 : 0 }));
    return Response.json({ model: "gpt-6-luna", service_tier: "default", usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } }, choices: [{ message: { role: "assistant", content: JSON.stringify({ requirements }) }, finish_reason: "stop" }] });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = real; close(); for (const [name, value] of previous) if (value === undefined) delete process.env[name]; else process.env[name] = value; });

const connect = () => { const db = getDrizzleDb().$client; return new ReviewJobs(db, connectJudge({ database: db, spend: createSpendLedger(db, { providerCeilings: { openai: 0, anthropic: 0 } }) }), () => LATER); };
async function send(jobs: ReviewJobs, maxCostUsd = .01) {
  const plan = await jobs.plan(["run"]), [run] = plan.runs;
  jobs.start({ runs: [{ runId: "run", fingerprint: run.fingerprint!, again: run.reviewed }], operationKey: OPERATION, consent: { maxCalls: 1, maxCostUsd } });
  while (jobs.get(OPERATION).status === "running") await Bun.sleep(1);
  return { plan, run, job: jobs.get(OPERATION) };
}

test("what is sent is what the plan shows, and its answer names a step and its cost", async () => {
  captureScene({ system: "Renew a loan once.", user: "Renew L1 for me", tools: ["renew_loan"], steps: [{ tool: "renew_loan", args: { loan_id: "L2" }, result: { due: "2026-12-20" } }], reply: "It is renewed until 20 December." });
  const { plan, run, job } = await send(connect());
  expect(job.runs).toEqual([{ runId: "run", status: "done", reason: null }]);
  expect(bodies).toHaveLength(1);
  const { messages } = JSON.parse(bodies[0]) as { messages: Array<{ content: string }> }, [instructions, record] = plan.preview!.split("\n\n{\n");
  expect(messages[0].content).toBe(instructions);
  expect(JSON.parse(messages[1].content)).toEqual(JSON.parse(`{\n${record}`));
  expect(plan.preview).toContain("- renew_loan"); expect(plan.preview).toContain("Renew a loan once.");
  const answer = readAiReview(getDrizzleDb().$client, "run")!;
  expect(answer.findings).toMatchObject([{ title: "A tool was called with the wrong details", steps: [{ spanId: "tool-0", name: "renew_loan" }], check: { usesJudge: true } }]);
  expect(job.costUsd).toBeGreaterThan(0); expect(job.costUsd).toBeLessThanOrEqual(run.ceilingUsd!);
});
test("a password in the conversation or in a result never leaves this machine", async () => {
  const secret = "hunter2x", body = JSON.stringify({ access_token: secret });
  captureScene({ system: "Be brief.", history: [{ role: "user", parts: [{ type: "text", content: `My settings are ${JSON.stringify({ user: "desk", password: secret })}.` }] }, { role: "assistant", parts: [{ type: "text", content: "Noted." }] }],
    user: "Renew L1", steps: [{ tool: "http_request", args: { method: "POST", body: JSON.stringify({ password: secret }) }, result: { status: 200, body } }], reply: "It is renewed." });
  const { plan, job } = await send(connect());
  expect(plan.preview ?? "").not.toContain(secret);
  expect(job.runs[0].status).toBe("done");
  expect(bodies.join()).not.toContain(secret);
  expect(bodies.join()).toContain("hidden from this review only");
});
test.each(["db", "secret"])("a password on the first line below %s never leaves this machine, and the results are still sent", async (parent) => {
  const secret = "hunter2x", nested = `${parent}:\n  password: ${secret}\n`, workflow = "on: push\npermissions:\n  id-token: write\n  contents: read\n";
  captureScene({ system: `You deploy.\ndb:\n  password: ${secret}`, user: "Set up the database", tools: [{ name: "write_file", description: `Writes a file such as ${nested}` }],
    steps: [{ tool: "write_file", args: { content: nested } }, { tool: "read_file", args: {}, result: nested }, { tool: "read_file", args: {}, result: workflow }], reply: "It is set up." });
  const { plan, run, job } = await send(connect());
  expect(run).toMatchObject({ seesTools: "results" }); expect(job.runs[0].status).toBe("done");
  expect(bodies).toHaveLength(1); expect(bodies[0]).toContain("contents: read"); expect(bodies[0]).toContain("hidden from this review only");
  expect(bodies[0]).not.toContain(secret); expect(plan.preview).not.toContain(secret);
});
test("a limit below the price sends nothing", async () => {
  captureScene({ steps: [{ tool: "renew_loan", args: { loan_id: "L1" }, result: { due: "2026-12-20" } }], reply: "It is renewed." });
  const { job } = await send(connect(), .000_001);
  expect(job).toMatchObject({ costUsd: 0, runs: [{ status: "notReviewed", reason: "Cost limit reached before this check" }] });
  expect(bodies).toEqual([]);
});
test("without a key nothing can start, and the plan says so", async () => {
  delete process.env.OPENAI_API_KEY;
  captureScene({});
  const plan = await connect().plan(["run"]);
  expect(plan.unavailable).toContain("Add an OpenAI key");
  expect(() => connect().start({ runs: [{ runId: "run", fingerprint: plan.runs[0].fingerprint!, again: false }], operationKey: OPERATION, consent: { maxCalls: 1, maxCostUsd: .01 } })).toThrow("Add an OpenAI key");
});
