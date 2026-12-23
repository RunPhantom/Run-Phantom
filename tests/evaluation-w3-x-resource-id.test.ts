import { describe, expect, test } from "bun:test";
import { parseOtlpRequest } from "../src/parse";
import { decodeOtlpProtobuf } from "../src/otlp-protobuf";

const RUN = "0d0f0b8a-5a0e-4a53-9a43-0d7e9f5f6c11";
const text = (key: string, stringValue: string) => ({ key, value: { stringValue } });
type Attribute = { key: string; value: Record<string, unknown> };
function trace(resource: Attribute[] | undefined, attributes: Attribute[] = []) {
  return { resourceSpans: [{ ...(resource ? { resource: { attributes: resource } } : {}), scopeSpans: [{ scope: { name: "agent" }, spans: [
    { traceId: "00112233445566778899aabbccddeeff", spanId: "0011223344556677", name: "answer", startTimeUnixNano: "1000000", endTimeUnixNano: "2000000", attributes },
    { traceId: "00112233445566778899aabbccddeeff", spanId: "0011223344556688", parentSpanId: "0011223344556677", name: "search", startTimeUnixNano: "1000000", endTimeUnixNano: "2000000", attributes: [text("tool.name", "search")] },
  ] }] }] };
}
const ids = (body: unknown) => parseOtlpRequest(body).map(span => span.processRunId);

describe("a run ID in OTEL_RESOURCE_ATTRIBUTES", () => {
  test("names the run of every span the process sent", () => {
    expect(ids(trace([text("service.name", "agent"), text("runphantom.event.id", RUN)]))).toEqual([RUN, RUN]);
  });

  test("stands beside an ID that the agent set itself, and never replaces it", () => {
    const resource = [text("runphantom.event.id", RUN)];
    for (const key of ["runphantom.event.id", "ai.telemetry.metadata.runphantom.eventId", "traceloop.association.properties.event_id"]) {
      expect(parseOtlpRequest(trace(resource, [text(key, "own")])).map(span => [span.eventId, span.processRunId])).toEqual([["own", RUN], [undefined, RUN]]);
    }
  });

  test("changes nothing else about the spans", () => {
    const resource = [text("service.name", "agent"), text("deployment.environment", "test")], attributes = [text("runphantom.span.kind", "agent_root"), text("runphantom.input", "hi"), text("user.id", "u1")];
    const plain = parseOtlpRequest(trace(resource, attributes)), named = parseOtlpRequest(trace([...resource, text("runphantom.event.id", RUN)], attributes));
    const rest = ({ processRunId: _id, attributes: { "runphantom.event.id": _attribute, ...attributes }, otlpEvidence: _evidence, ...span }: (typeof plain)[number]) => ({ ...span, attributes });
    expect(named.map(rest)).toEqual(plain.map(rest));
  });

  test("leaves an ordinary trace without an ID", () => {
    // Resource values that only look like the span keys stay plain attributes, as they were before.
    for (const resource of [undefined, [], [text("service.name", "agent")],
      [text("runphantom.event.name", "x"), text("runphantom.user.id", "u"), text("runphantom.conversation.id", "c"), text("traceloop.association.properties.event_id", "e"), text("runphantom.replay.run_id", "r")]]) {
      for (const span of parseOtlpRequest(trace(resource))) {
        expect([span.processRunId, span.eventId, span.eventName, span.userId, span.convoId, span.replayRunId]).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
      }
    }
  });

  test("is ignored when it is empty, not text, too long or given twice", () => {
    for (const values of [[text("runphantom.event.id", "")], [text("runphantom.event.id", " ")], [{ key: "runphantom.event.id", value: { intValue: "7" } }], [text("runphantom.event.id", "x".repeat(129))],
      [text("runphantom.event.id", RUN), text("runphantom.event.id", "other")]]) expect(ids(trace(values))).toEqual([undefined, undefined]);
  });

  test("arrives through protobuf as well, which most exporters send", () => {
    const string = (field: number, value: string | Buffer) => { const bytes = Buffer.from(value as string); return Buffer.concat([Buffer.from([field << 3 | 2, bytes.length]), bytes]); };
    const attribute = Buffer.concat([string(1, "runphantom.event.id"), string(2, string(1, RUN))]);
    const span = Buffer.concat([string(1, Buffer.alloc(16, 1)), string(2, Buffer.alloc(8, 2)), string(5, "answer")]);
    const body = decodeOtlpProtobuf(string(1, Buffer.concat([string(1, string(1, attribute)), string(2, string(2, span))])));
    expect(ids(body)).toEqual([RUN]);
  });
});
