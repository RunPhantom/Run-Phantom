import { afterAll, beforeAll, expect, test } from "bun:test";
import { getDrizzleDb, insertSpan, upsertRun } from "../src/db";
import { EvaluationMcpFixture } from "./helpers/evaluation-mcp-fixture";

const RUN = "long-run", STEPS = 1500, FAILED = 700, fixture = new EvaluationMcpFixture({});
beforeAll(async () => {
  await fixture.setup();
  getDrizzleDb().transaction(() => {
    upsertRun({ id: RUN, name: "support", started_at: 1, last_updated_at: STEPS });
    insertSpan({ id: "root", run_id: RUN, name: "support", span_type: "AGENT_ROOT", status: "OK", start_time_ms: 1, end_time_ms: STEPS + 1, duration_ms: STEPS });
    for (let index = 1; index < STEPS; index++) insertSpan({ id: `step-${index}`, run_id: RUN, parent_span_id: "root", name: `tool_${index % 20}`, span_type: "TOOL_CALL", status: index === FAILED ? "ERROR" : "OK",
      input_payload: "x".repeat(200), output_payload: "y".repeat(200), start_time_ms: 1 + index, end_time_ms: 2 + index, duration_ms: 1 });
  });
});
afterAll(async () => { await fixture.cleanup(); });

interface Outline { run: { span_count: number }; spans: Array<{ id: string }>; spans_omitted?: number; errors: Array<{ span_id: string }>; errors_total: number; summary: { tool_calls: { total: number; by_name: Array<{ name: string }>; names_omitted?: number } } }
async function outline(args: object = {}): Promise<{ text: string; value: Outline }> {
  const result = await fixture.client!.callTool({ name: "get_run_outline", arguments: { run_id: RUN, ...args } }), { text } = (result.content as Array<{ text: string }>)[0];
  return { text, value: JSON.parse(text) as Outline };
}

test("a coding agent gets the outline of a long run in a size that it can read", async () => {
  const { text, value } = await outline();
  expect(text.length).toBeLessThan(80_000);
  expect(value.spans).toHaveLength(100);
  expect([value.spans[0].id, value.spans.at(-1)!.id, value.spans_omitted]).toEqual(["root", `step-${STEPS - 1}`, STEPS - 100]);
});

test("what is left out is still counted, and a failed step in the middle is still listed", async () => {
  const { value } = await outline();
  expect([value.run.span_count, value.summary.tool_calls.total]).toEqual([STEPS, STEPS - 1]);
  expect(value.errors.map(error => error.span_id)).toEqual([`step-${FAILED}`]);
});

test("more steps can be asked for, up to a limit", async () => {
  expect((await outline({ max_spans: 5 })).value.spans.map(span => span.id)).toEqual(["root", "step-1", "step-2", "step-1498", "step-1499"]);
  expect((await outline({ max_spans: 5000 })).value.spans).toHaveLength(1000);
});

test("the page still gets every step, and a wrong limit is refused", async () => {
  const get = (query: string) => fetch(`${fixture.url}/api/runs/${RUN}/outline${query}`), all = await (await get("")).json() as Outline;
  expect([all.spans.length, all.spans_omitted]).toEqual([STEPS, undefined]);
  for (const wrong of ["0", "-1", "1.5", "x", ""]) expect((await get(`?max_spans=${wrong}`)).status).toBe(400);
});

test("an agent learns how many steps failed when the list of failures is cut", async () => {
  getDrizzleDb().$client.exec("UPDATE spans SET status='ERROR' WHERE run_id='long-run' AND start_time_ms BETWEEN 600 AND 699");
  try {
    const { value } = await outline();
    expect([value.errors.length, value.errors_total]).toEqual([50, 101]);
  } finally { getDrizzleDb().$client.exec("UPDATE spans SET status='OK' WHERE run_id='long-run' AND start_time_ms BETWEEN 600 AND 699"); }
});

test("a run with very many tool names stays readable, and names with failures come first", async () => {
  getDrizzleDb().$client.exec("UPDATE spans SET name='unique_'||id WHERE run_id='long-run' AND span_type='TOOL_CALL'");
  const { text, value } = await outline();
  expect(text.length).toBeLessThan(120_000);
  expect([value.summary.tool_calls.by_name.length, value.summary.tool_calls.names_omitted, value.summary.tool_calls.by_name[0].name]).toEqual([50, STEPS - 51, `unique_step-${FAILED}`]);
  const page = await (await fetch(`${fixture.url}/api/runs/${RUN}/outline`)).json() as Outline;
  expect([page.summary.tool_calls.by_name.length, page.summary.tool_calls.names_omitted]).toEqual([STEPS - 1, undefined]);
});
