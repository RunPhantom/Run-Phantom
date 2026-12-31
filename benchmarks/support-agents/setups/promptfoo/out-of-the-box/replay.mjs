import fs from 'node:fs';
const read = (f) => JSON.parse(fs.readFileSync(`${process.env.CORPUS}/${f}.json`, 'utf8'));

// Replays one recorded run: sends its spans into promptfoo's trace of this test and returns its final message and its tool calls.
export default class Replay {
  constructor(options) { this.config = options.config; }
  id = () => 'recorded-agent';
  callApi = async (id, { traceparent }) => {
    const { messages } = read(`openai/${id}`), otel = read(`otel/${id}`), [, traceId, root] = traceparent.split('-'), last = messages.at(-1);
    for (const span of otel.resourceSpans.flatMap((r) => r.scopeSpans).flatMap((s) => s.spans)) Object.assign(span, { traceId, parentSpanId: span.parentSpanId || root });
    await fetch('http://127.0.0.1:14318/v1/traces', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(otel) });
    return { output: (last.role === 'assistant' && last.content) || '', metadata: { tool_calls: messages.flatMap((m) => m.tool_calls ?? []) } }; } }
