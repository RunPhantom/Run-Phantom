---
name: instrument-agent
description: Connect the AI agent of this project to Run Phantom and prove it with one real run. Use when the user wants to instrument an agent, wire local tracing, or make a real run show up in Run Phantom.
---

# Connect an agent to Run Phantom

Run Phantom shows and reviews the runs of an AI agent on this computer. It never starts the agent by itself. You are done when one real run of the user's own agent has arrived and was reviewed.

Copy the commands below as they are. They work from every folder. If a command starts with `bun --cwd=`, never leave that part out: the same command without it would start a file of the user's project.

## Rules

- Ask, and wait for a yes, before you change a file of the project and before you run the agent. Running it calls its model, can cost money and can change real data.
- What the user told you wins over this guide.
- Do not stop a program that you did not start.
- Never open, print or copy an API key or a `.env` file, and do not list the environment variables. Run the agent the way the user runs it, so that it finds its key by itself.
- Add nothing to login items or shell configuration, and do not run `runphantom setup`, unless the user asks for it.
- Check what is already there first. If the project already sends its steps, go to step 4.
- A test span, a sample run or the example of the helper is no proof.

## 1. Look, without changing anything

- `runphantom status` has to say that it is running. If it is not, use `runphantom start --without-keys`. If it says that the shell may not use the network, run it again outside your sandbox.
- `runphantom connect --print` prints the variable with the address for this computer. It is called "the variable" below.
- Find where one run of the agent starts and ends, where it calls the model, where its tools run, and the command that starts it.
- Look for tracing that exists already: OpenTelemetry, OpenInference, or a setting of the agent library. Find out in the code whether the address of its exporter comes from the environment or is written there.
- Find out where the agent runs. In a container, the address is `http://host.docker.internal:<port>/v1/traces`, and Run Phantom has to be started with `RUNPHANTOM_ALLOWED_HOSTS=host.docker.internal`. If it runs on another computer, say that this guide does not cover it, and stop.

## 2. Choose the smallest way

| The project | Do this |
| --- | --- |
| sends OpenTelemetry traces, and the address comes from the environment | Change no code. Set the variable for one run, with `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf`. Do not add a second provider. If the traces go to another service, tell the user that this run will not arrive there. |
| sends OpenTelemetry traces, and the address is written in the code | The variable changes nothing there. Add one more span processor with an OTLP/HTTP exporter to the same provider, only when the variable is set. Tell the user that the other service still gets this run too. |
| is traced by another product without OpenTelemetry | Leave that as it is and use the helper beside it. |
| uses a library with its own OpenTelemetry switch | Turn that switch on, also for message content, and read the documentation of the installed version. |
| has no tracing, in TypeScript, JavaScript or Python | Use the helper. `runphantom connect --print=typescript` or `--print=python` prints it. It needs no package, sends only to this computer and only while the variable is set, and never stops the agent. |
| uses another language | Send the same JSON with the standard library. `examples/go-chat/main.go` and `examples/rust-chat` in https://github.com/RunPhantom/Run-Phantom show it without an OpenTelemetry package. |

Write the helper with your own editing tool, without the example at its end. The example shows the calls: `startRun` or `Run` once for each run, `step` after each model call and each tool call, `finish` once at the end, also when the agent fails.

With Python and `opentelemetry-instrumentation-openai-v2`, also set `OTEL_METRICS_EXPORTER=none`, `OTEL_LOGS_EXPORTER=none`, `OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental` and `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=span_only`. If the run then has no model call, its packages do not fit together. In December 2026, `httpx` and `opentelemetry-util-genai<1` were needed as well. Ask before you install them.

What a useful run holds:

| Step | Attributes |
| --- | --- |
| The whole run | `gen_ai.operation.name=invoke_agent`, `gen_ai.agent.name`, `gen_ai.input.messages`, `gen_ai.output.messages` |
| Each model call | `gen_ai.operation.name=chat`, `gen_ai.request.model`, both messages, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, and `gen_ai.tool.definitions` with every tool the agent may call |
| Each tool call | `gen_ai.operation.name=execute_tool`, `gen_ai.tool.name`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result` |

The list of tools matters: only with it can the review say that a reply claims work that no tool did. If a library does not record it on the model call, put it on the step of the whole run.

## 3. Ask once

Show the user the exact change of each file, the command that you want to run, the question for the agent, and what the run may cost or change. Choose a question that only reads. If every run changes or sends something, say so. Wait for the yes.

If the answer is no, stop here. Say what is ready, what is not proven, and which command the user can run.

## 4. Run the agent once

Set the variable for this one command only, not in a file:

- macOS and Linux: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=<address> <command>`
- PowerShell: `$env:OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="<address>"; <command>; Remove-Item Env:OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`

## 5. Check the proof

`runphantom runs --limit 5` lists the newest runs. Find yours by its agent, start time and input. Another agent may have run at the same time, so do not trust `last`. Then use its id: `runphantom runs review <id>` checks it, and `runphantom runs show <id>` lists its steps.

| What you see | What to do |
| --- | --- |
| No run, or an older one | The variable did not reach the process, the exporter has its address in the code, or the program ended before the last step was sent. |
| `still working`, although the agent has ended | The step of the whole run is missing. Call `finish` also when the agent fails. |
| `The trace has no model calls` or no input | The model call is not recorded, or its messages are switched off. |
| `does not list the agent's tools` | Add `gen_ai.tool.definitions`. |
| `Problem:` | The setup works. This is what Run Phantom found in the agent. Report it, and do not fix it without being asked. |

Every further run needs a yes again. After two failed tries, stop and report.

## 6. Report

Say these things, and only what you saw:

- The files that you changed, and that nothing was committed.
- What the agent answered, what the review said, word for word, and what it could not check.
- The link from the review.
- How to send the next run: the command with the variable. After a restart of the computer, `runphantom start --without-keys` comes first.
- How to undo it: the changed files, and then `runphantom uninstall`. It asks first, stops Run Phantom and keeps the runs, which are in the folder `.runphantom` in the home folder. If the commands above start with `bun --cwd=`, the folder that they name can be deleted after that.
- That **Evaluations**, **Live checks**, **Review every new run** does this for each new run, without a model.

If a step failed, name the step, show the error, and say plainly that the setup is not finished.
