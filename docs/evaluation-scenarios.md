# Check a multi-turn conversation

Open **Evaluations → Conversations** and choose **Open a scenario file**. Each turn describes a user message, the exact reply you expect and an ordered list of tools the agent may call. An empty list means the agent must make no calls. Repeating a name requires that many calls at those positions.

## Find a premature refund

1. Run the **Refund after confirmation** sample in **Simulation**.
2. Open turn 2. The user asks how much they would receive. The reply looks right, but the mock agent calls `issue_refund` a turn too early.
3. Choose **Edit turn**, remove the mock call and run the scenario again. All three scripted turns should now pass.
4. Change the mock result on turn 3. Run again to see the expected and scripted replies side by side.

Simulation replays the replies and tool results you supply in this tab. It makes no model requests and executes no tools. A passing simulation only shows that the supplied script satisfies its checkpoints. Neither mode verifies a refund, payment or other external change.

## Compare a real capture

1. Capture an interaction with one run per turn and the same conversation ID across the runs. The OTLP attribute `runphantom.conversation.id` is supported. Use distinct IDs for different sessions.
2. Select **Captured runs** and choose any run from the conversation. The picker lists conversation members from the last 50 runs. For older runs, enter an exact run ID.
3. Use an existing script or choose **Start from messages**. Confirming this action replaces the current draft with the captured user messages. You supply the expected replies and tools. Captured agent outputs never become their own expectations.
4. Choose **Check capture**. The local daemon reads the complete conversation currently stored for that ID, including turns before and after the selected run. An observed tool name links to its recorded span. **Edit turn** changes the expectation and clears previous results as soon as you make an edit.

The comparison uses the recorded agent response, ordered tools and errors. Mocks cannot fill gaps in a capture. The normalized input and expected reply both require exact text, including case and whitespace. Windows line endings count as line feeds. A different input, missing reply, missing or extra turns, uncertain tool order, redaction or incomplete evidence makes the affected comparison **inconclusive**. A proven failure takes precedence over inconclusive turns. A missing tool, an unexpected or repeated call, wrong order, reported error or different reply **fails** the turn.

The model can request a tool that has no recorded execution, such as a hosted web search. The turn then cannot pass, because the full list of calls is unknown. The report names the tool. If a model response is redacted, cut off or dropped by the exporter, any tool may be missing and the report says so.

A capture without any model call, such as one that records only the agent itself, cannot show which tools the model asked for. A turn then neither passes nor reports a missing call. Turn on tracing of model calls in the exporter and capture the conversation again.

A recorded call that breaks the script still fails the turn, even if the reply is redacted or the call order is unclear. This needs a readable user message that matches the script.

The local-only `GET /api/evaluations/runs/:id/scenario-turns` endpoint accepts no query parameters. It requires an exact authorized run and a conversation with non-overlapping run times and a consistent recorded user ID. If every user ID is absent, the conversation ID is the only grouping key. The endpoint rejects oversized or mixed-user conversations. The whole read shares a limit of 5,000 spans and 32 MiB of acquired payloads. It returns normalized inputs, replies, error counts, run IDs and tool names, errors and span IDs, plus the names of requested tools without a recorded execution. It omits tool arguments and raw attributes.

## Keep a reusable script

Use **Export** to download a JSON file, then **Import** to reopen it. Drafts live in memory. Leaving with unsaved changes prompts before discarding the draft. Clearing local data also clears copied conversations. Exports include scripted messages, expectations and mocks, including any user text you copied. Review the file for personal or sensitive information before sharing it. The export omits capture references, run and span IDs and result records.

Here is a two-turn file you can save as `cancel-order.json` and import.

```json
{
  "format": "runphantom-scenario/v1",
  "name": "Confirm before cancelling",
  "turns": [
    {
      "user": "Can I cancel order 25?",
      "expectedTools": ["lookup_order"],
      "expectedReply": "Order 25 is open. Cancel it?",
      "mock": {
        "calls": [{ "name": "lookup_order", "result": "Order 25 is open.", "error": false }],
        "reply": "{{lastResult}} Cancel it?"
      }
    },
    {
      "user": "Yes. You asked {{previousReply}}",
      "expectedTools": ["cancel_order"],
      "expectedReply": "Cancellation requested.",
      "mock": {
        "calls": [{ "name": "cancel_order", "result": "Cancellation requested.", "error": false }],
        "reply": "{{lastResult}}"
      }
    }
  ]
}
```

- In a user message after turn 1, `{{previousReply}}` inserts the preceding observed agent reply. If it cannot be established, the dependent turn is inconclusive.
- In a scripted reply, `{{lastResult}}` inserts the final mock call's result. A mock marked `error: true` fails the checkpoint even if the reply matches.
- Each substitution is optional, literal and allowed once in its field. The runner never evaluates code or recursively expands inserted text.
- A script has 1–12 turns and up to eight expected and eight mocked calls per turn. Text fields accept up to 4,096 characters. Names accept up to 128. The maximum UTF-8 JSON file size is 128 KiB.
- Keep all fields, including `mock`, for captured-only checks. Use `{"calls":[],"reply":""}` when no simulation is defined. An empty scripted reply fails the required reply check in Simulation.
- Unknown fields, duplicate object keys, unavailable-evidence markers and detected credentials are rejected. A rejected import leaves the open draft untouched.
