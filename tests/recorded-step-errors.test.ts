import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb, getRunWithSpans, insertSpan, upsertRun } from "../src/db";
import { evaluateRule } from "../src/evaluations/rules";
import { loadSnapshot } from "../src/evaluations/loader";
import { parseOtlpRequest } from "../src/parse";
import { deriveRunStatus, runErrorEvidenceFromSpans } from "../src/run-status";

type Status = { code?: number | string } | undefined;
const attributes = (values: Record<string, string>) => Object.entries(values).map(([key, value]) => ({ key, value: { stringValue: value } }));
const messages = (role: string, content: string) => JSON.stringify([{ role, parts: [{ type: "text", content }] }]);
const trace = (status: Status, errorType: string | undefined) => {
  const traceId = "a".repeat(32), root = "b".repeat(16);
  const span = (spanId: string, name: string, values: Record<string, string>, more: object = {}) => ({ traceId, spanId, name, kind: 1, parentSpanId: spanId === root ? undefined : root,
    startTimeUnixNano: "1798000000000000000", endTimeUnixNano: "1798000001000000000", attributes: attributes(values), ...more });
  return { resourceSpans: [{ scopeSpans: [{ spans: [
    span(root, "invoke_agent support", { "gen_ai.operation.name": "invoke_agent", "gen_ai.input.messages": messages("user", "Refund A1"), "gen_ai.output.messages": messages("assistant", "Done") }),
    span("c".repeat(16), "chat model", { "gen_ai.operation.name": "chat", "gen_ai.request.model": "model", "gen_ai.input.messages": messages("user", "Refund A1"), "gen_ai.output.messages": messages("assistant", "Done") }),
    span("d".repeat(16), "execute_tool refund", { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "refund", ...(errorType === undefined ? {} : { "error.type": errorType }) }, { status }),
  ] }] }] };
};
const toolStatus = (status: Status, errorType?: string) => parseOtlpRequest(trace(status, errorType)).find(span => span.name === "refund")!.status;

describe("the status of a step that states an error type", () => {
  // OpenTelemetry sets error.type only when the operation ended with an error.
  test.each([[undefined], [{}], [{ code: 0 }], [{ code: "0" }], [{ code: "STATUS_CODE_UNSET" }]])("is an error when the exporter left the status unset: %j", status => {
    expect(toolStatus(status, "timeout")).toBe("ERROR");
  });
  test.each([[{ code: 1 }], [{ code: "1" }], [{ code: "STATUS_CODE_OK" }]])("stays OK when the exporter says so: %j", status => {
    expect(toolStatus(status, "timeout")).toBe("OK");
  });
  test("keeps the reason that an event of the step gives", () => {
    const body = trace(undefined, "timeout"), step = body.resourceSpans[0].scopeSpans[0].spans[2] as { events?: object[] };
    step.events = [{ name: "log", timeUnixNano: "1798000000500000000", attributes: attributes({ message: "The payment service refused" }) }];
    const read = parseOtlpRequest(body).find(span => span.name === "refund")!;
    expect(read.status).toBe("ERROR");
    expect(read.attributes["otel.status.message"]).toBe("The payment service refused");
  });
  test("stays OK without an error type, or with an empty one", () => {
    expect(toolStatus(undefined)).toBe("OK");
    expect(toolStatus({ code: 0 }, " ")).toBe("OK");
  });
});

describe("a captured run with such a step", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "runphantom-step-errors-"));
  const oldPath = process.env.RUNPHANTOM_DB_PATH;
  beforeAll(() => { closeDb(); process.env.RUNPHANTOM_DB_PATH = path.join(directory, "runs.db"); });
  afterAll(() => {
    closeDb();
    if (oldPath === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = oldPath;
    rmSync(directory, { recursive: true, force: true });
  });

  test("fails the check that no step fails, and is listed with a tool error", () => {
    const id = "a".repeat(32);
    upsertRun({ id, name: "invoke_agent support", started_at: 1_798_000_000_000, last_updated_at: 1_798_000_001_000 });
    for (const span of parseOtlpRequest(trace({ code: 0 }, "timeout"))) insertSpan({ id: span.spanId, run_id: id, parent_span_id: span.parentSpanId, name: span.name, span_type: span.spanType, status: span.status,
      input_payload: span.inputPayload, output_payload: span.outputPayload, start_time_ms: span.startTimeMs, end_time_ms: span.endTimeMs, duration_ms: span.durationMs, attributes: JSON.stringify(span.attributes) });
    expect(evaluateRule({ kind: "errors", max: 0 }, loadSnapshot(id)).status).toBe("fail");
    expect(deriveRunStatus({ finished: 1, last_updated_at: null, ...runErrorEvidenceFromSpans(getRunWithSpans(id)!.spans) }).status).toBe("completed_with_errors");
  });
});
