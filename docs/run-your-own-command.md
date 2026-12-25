# Run dataset cases with your own command

`runphantom eval exec` starts your agent once per case, waits for its trace,
checks it and decides the release gate. Use it for any agent you can start from
a terminal, paid or free. Your agent needs OpenTelemetry tracing, but no
Run Phantom code.

```bash
runphantom eval exec support.json -- bun agent.ts
runphantom eval exec support.json --stop-after-usd 1 -- python agent.py
```

`runphantom` is the installed command. The [README](../README.md#install) shows
how to build it once. Run Phantom has to be running already.

`support.json` is a dataset file. Open a dataset in **Evaluations → Datasets** and
choose **Download file** under **Repository file** to get one. If you see
**Prepare for a repository file** instead, choose that first.

## Before anything starts

The command prints your command, the number of runs, the cost limit and
this warning: "This may call paid models and change real data." It then asks. The
line shows every argument, so keep keys in environment variables. In
CI nobody can answer, so add `--allow-side-effects`. Without an answer or that
option it ends with exit code 2 and starts nothing.

If the saved dataset differs from the file, the difference is printed and nothing
starts. Add `--apply` to save the file as a new revision.

## What your command receives

Your command starts in the directory you are in, one run after another. No shell
reads the arguments or the input, so nothing in them is ever executed. On Windows,
name a program such as `bun` or `node`. Scripts such as `npx.cmd` need a shell and
are refused.

- **Standard input** holds the input of the case. Record exactly this text as the
  input of the trace. A trace about another input cannot be checked.
- **`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`** is the address of Run Phantom.
- **`OTEL_RESOURCE_ATTRIBUTES`** names the run in `runphantom.event.id`. The
  Python SDK and the Node `NodeSDK` read it by themselves. If you build a tracer
  provider by hand in JavaScript, add
  `detectResources({ detectors: [envDetector] })` as its resource.
- **`RUNPHANTOM_RUN_ID`** holds the same name, for an agent that builds its traces
  without an SDK. Set it as `runphantom.event.id`. The TypeScript and Python code
  under **Connect an agent** does this by itself.

Each run gets a new name, and must send one new trace that carries it. Variables
that would switch tracing off, sample or shorten it, or join it to another trace
(`TRACEPARENT`, `OTEL_SDK_DISABLED`, `OTEL_TRACES_SAMPLER`, `OTEL_CONFIG_FILE`, the
`OTEL_..._LIMIT` variables and similar) are removed. Your other variables are passed
on as your shell set them.

Send the trace before your program ends, for example with `provider.shutdown()`.
A trace that arrives within the next 10 seconds is still found. Checking starts once
every trace looks finished. If something else sends more steps later, such as a
tool server or a collector, add `--trace-wait 20`: each pass over the cases then
always waits that long before it is checked.

What your command prints appears in the terminal on standard error. The report
goes to standard output. Processes that a run leaves in the background are
stopped before the next run. On Linux and Windows this includes services that detach
themselves. On macOS, a process that starts a session of its own cannot be found and
keeps running. So does anything that another service starts for you, such as Docker.

## Agents that are built with a framework

Most libraries record the question and the reply by themselves, and nothing is missing.
Agents of LangChain and LangGraph that are traced with OpenInference are read this way too, as long as
the graph shows clearly which model call wrote the reply. Use the step below if a
node changes the reply, if the agent returns a structured answer through a tool, or if several
graphs or other model calls run for one question.
Some runs do not show them clearly: several agents hand a conversation over, as in the
OpenAI Agents SDK, or a library sends more than one trace for one run. The result then says
that it is not clear what the run was asked, or that more than one trace arrived.

Put one step of your own around the agent. Everything inside it becomes one run, with
one question and one reply:

```python
import sys
from opentelemetry import trace

question = sys.stdin.read()
with trace.get_tracer("my-agent").start_as_current_span("support-agent", attributes={
    "gen_ai.operation.name": "invoke_agent",
    "runphantom.input": question,
}) as step:
    answer = run_my_agent(question)  # build the agent in here as well
    step.set_attribute("runphantom.output", answer)
trace.get_tracer_provider().shutdown()
```

This helps outside of `eval exec` too, for example when you make a case from such a run.
Leave the name of the agent out of this step, because the agents inside have their own.

## What counts as a pass

A case passes only when its own trace arrived, every check passed and your
command ended with exit code 0. These are never a pass:

| What happened | Result |
|---|---|
| No trace arrived, although the command ended with 0 | Could not be checked |
| The trace belongs to another run, holds older steps, or there are two | Could not be checked |
| The command failed or took too long | Failed if the trace proves a failure, otherwise could not be checked |
| The trace records another input | Could not be checked |
| The trace changed after the checks | No decision, and the saved result becomes unknown |

If the first of several runs cannot be checked, the rest does not start, because
the same thing is probably wrong with all of them. `--keep-going` runs them anyway.

| Exit code | Meaning |
|---|---|
| 0 | The gate passed |
| 1 | Blocked: a case failed, got worse or could not be checked |
| 2 | No decision: wrong arguments, no daemon, no consent, stopped, a limit reached, or only some cases were run |

## Code version

In a Git repository, each run records the commit, whether anything was uncommitted,
and a fingerprint of every file that Git tracks or would add, but no contents.
Submodules, nested repositories and files beyond the first 10,000 are not covered. The
command says so, because it cannot notice an edit there. With `--baseline`, the command
lists the files that changed since then, except with `--baseline file`, where Git shows it. If a file changes while your command runs,
that run proves nothing and no other run starts. Put files that your agent or a log
writes into `.gitignore`.

## Cost

`--stop-after-usd 1` adds up the captured cost after each run and does not start the
next one once the sum reaches the limit. The run in progress can go over it. A
cost is what the trace reports, or an estimate from list prices when the model
and its tokens are known. If the cost of a run is unknown, the command stops.
A trace without any model call has an unknown cost too, because a call may have
gone unrecorded. Calls to a model judge have their own limit,
`--max-judge-cost-usd`.

## Stopping

Ctrl+C stops the running command and everything it started, and saves no result
for the pass in progress. A second Ctrl+C does not wait for your command to end by
itself. What your command already did cannot be undone. The traces of finished
runs stay in **Runs**. Ctrl+Z pauses only this command. Your agent goes on until its
run ends.

## Prove a fix

A case that failed here can be proved with the same command:

```bash
runphantom eval prove --experiment EXPERIMENT_ID --case CASE_ID -- bun agent.ts
```

Open the failed case, choose **Check my fix** or **Copy fix brief**, and copy the command with both IDs. Only the
program and its script are saved, because other arguments can hold secrets, so write your whole command in place of `YOUR_COMMAND`. It runs that one case five times
with the checks that failed, asks first, stops as soon as one run cannot be checked, and accepts `--runs`, `--stop-after-usd`, `--call-timeout` and `--trace-wait`. Exit code 0 means that every run
passed, 1 that it still fails, and 2 that nothing was decided. It never changes the release gate.

## Several runs and comparisons

`--runs 5 --needs 4` runs each case five times and accepts one failure. A case with
a must-pass tag always needs every run. `--baseline file` compares with the
[approved baseline in your repository](dataset-runs.md#keep-the-approved-baseline-in-your-repository),
and `--baseline approved` or `--baseline EXPERIMENT_ID` with an earlier result on this machine. `--case KEY` runs only
that case while you work on it, and never decides a release.
`runphantom eval exec --help` lists every option.
