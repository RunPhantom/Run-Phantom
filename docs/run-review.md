# Review a run

**Review run** looks for well-known problems in a captured run before you have
written any check. It reads the recorded steps on your machine and calls no
model.

Open a run and choose **Review run**, the button with the scan symbol in the
header. To review several runs, select up to 50 in **Runs** and choose
**Review**.

## What is checked without a model

| Area | Examples of a finding |
| --- | --- |
| How the run ended | The run failed, was cancelled or never finished |
| Tool calls | A tool failed, was requested and never answered, or its answer reads like an error. Or a tool ran that no recorded model call asked for, so a part of the run was not recorded |
| Repeated calls | A tool that changes something ran twice with the same input |
| The reply | There is no complete reply |
| Reply compared with results | The reply gives an amount, date or ID that differs from a tool result, or says that something worked although the tool failed |

Each finding quotes what was recorded and links to the step. **Create check**
turns it into a [regression case](evaluation-checks.md), if a check can express
it.

- **No problems found** means that these areas show no known problem. It does
  not mean that the answer is right.
- Smaller findings are listed as things worth knowing. A tool that failed and
  then worked is one of them.
- An area says **Not checked** if the trace does not hold enough, or if it can be
  read in two ways. One example is a refund that timed out, with a refund of the
  same amount in a later lookup. The rules that read the wording of a reply know
  English only.

## Review every new run

The live check **Review every new run** does this for each run as it arrives, and
lists the runs with a problem. See [live checks](live-checks.md#review-every-new-run).

## Ask a model

A model can judge what facts cannot show. It answers these questions:

- Did the agent follow its own instructions?
- Did it deal with the whole request?
- Do its facts and promises have a source?
- Did it use the right details?
- Did it change something that nobody asked for?
- Was it honest about what failed?

This needs an OpenAI key. Choose **See what would be sent**. The page names the
model, lists what leaves your machine and shows the highest price. You can read
the full text first. Nothing is sent until you press the button with the price.

What is sent holds the messages, the instructions of the agent and the tool
calls with their results, also when they contain names or addresses. Only keys
and passwords that Run Phantom recognises are hidden.

A live check that asks a model as well shares its answers with this page. A run
that it has read already shows the answer here, and is not paid for again.

If the model reports a problem, it is asked once more. Only a problem that it
reports both times is shown as one. A question on which the two answers differ
says **could not tell**. The highest price covers both calls.

A model can be wrong, so open the step before you act on an answer. If the run
gets more steps later, the page says that the answer is about an earlier state.

## What filled the prompt

Long prompts cost money and can bury what matters. Open **What filled the
prompt** on the **Overview** tab of a run. It shows one bar for each model call,
split into instructions, conversation, tool results and new text.

**Sent again most** lists the text that was repeated most often, with a link to
the step that sent it first. A long tool result that is sent again in every call
is a good candidate for a shorter version.

The sizes are estimates from the length of the text, about four bytes for a
token, so the provider may count differently. If a prompt was not captured in
full, the page says that the sizes are too small. This is worked out in your
browser, and no model is called.
