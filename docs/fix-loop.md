# Check a fix

You changed your agent because one run went wrong. **Check my fix** sends the same input to your agent again, five times by default, and lets the checks decide. One good run is not enough, because agents do not always answer in the same way.

## Before you start

Run Phantom has to know how to start your agent. [Replay setup](../skills/setup-agent-replay/SKILL.md) describes the small server that your agent project needs. Then register the project once:

```bash
runphantom replay register --cwd=/path/to/agent-project
```

A run must also say which agent made it. Set the attribute `runphantom.event.name` on the first span of each run, with the name that the agent has in `.runphantom/agents.yaml`. The OpenTelemetry attribute `gen_ai.agent.name` is not used for this, because one run can hold several agents. A run that was recorded without the name cannot be checked this way, so record the failure again.

Each new run must carry the `replayRunId` that your server received, in the attribute `runphantom.replay.run_id`. Your server gets the address for its trace in `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`. Without the ID or the trace, the answer is **Could not check**.

## Check it

1. Open the failed run, or the failed case in an experiment, and choose **Check my fix**. The button also appears on a run that completed with a tool error.
2. Choose what must pass: the checks of a case that failed on this run, or **Other checks** that you write here. The panel shows what they say about the original run.
3. Choose how many times to run it, from 1 to 10, and start. This runs your real agent. It may cost money and change data.

The same in a terminal:

```bash
runphantom eval prove --experiment EXPERIMENT_ID --case CASE_ID
```

It asks first, or needs `--allow-side-effects`. It exits with 0 only when every run passed, with 1 when it still fails, and with 2 when nothing was decided.

## Read the answer

| Answer | Meaning |
|---|---|
| Fixed 5 of 5 | Every run was graded and passed |
| Still failing 2 of 5 | At least one run failed, and it is not known to be another failure |
| Fails differently 1 of 5 | The original check passes now, and every failure is another one |
| Could not check | At least one run has no usable evidence, or the code changed while the runs were going |

- It needs at least one check that failed on the original run. A run that ends without an error proves nothing.
- It needs an agent that is registered for replay, and a run with a recorded model call. For any other agent, the panel, the command and the brief name the command for the terminal below.
- It leaves out the recorded system prompt, system messages and model options. The agent must use its own when they are absent. Otherwise a changed prompt would never be tested.
- It uses the code on disk. A process keeps the code that it loaded, so Run Phantom stops the agent that it started earlier and starts it again before each check. This also ends any other run that this agent is working on.
- Run Phantom waits up to a minute for an agent that is still starting.
- It never stops an agent that you started yourself. When the project of that agent is registered, the check does not start. It asks you to stop your own process first, so that Run Phantom can start the agent. An agent that is not registered but already running is used as it is, and the answer says that its code may be older.
- Runs go one after another. It stops when a run leaves no trace, when the agent runs out of time, or when a file is written, even if the edit is taken back. A file that the agent writes itself belongs in `.gitignore`.
- A run that the agent did not finish can prove a failure but never a pass, because it may have stopped before the mistake. The same holds for a run whose trace ends in an error, whose last model call failed, whose reply was cut off or is empty, whatever the agent answered.
- A run that existed before the call, or that shares its ID with a second trace, does not count.
- It waits for late steps and grades a run again when they arrive. When steps arrive after the answer, that run counts as unknown. A model judge answers once per run and stays inside the call and cost limits that were agreed. A check with several requirements that now breaks another one counts as a different failure. When the judge gives no answer, the agent is not run again, and the result names the judge as the reason. The same holds when the cost limit cannot pay for another answer.
- An answer belongs to one failed case. A run that failed several cases is not called fixed while one of them is open.
- It never switches a branch and never changes the release gate.
- Only one check runs at a time. The newest 100 results are kept. A request keeps its identity after its result is removed, so it cannot run twice. A result keeps the values that the checks compared. Deleting the original run deletes them. Deleting a repeat deletes what its checks read, and keeps its verdict.

Without a registered agent, put the command that starts yours after `--`:

```bash
runphantom eval prove --experiment EXPERIMENT_ID --case CASE_ID -- bun agent.ts
```

It starts that command once per run in the terminal, under the [contract, consent and cost rules](run-your-own-command.md) of `runphantom eval exec`. `--stop-after-usd`, `--call-timeout` and `--trace-wait` work as they do there, and a model judge always needs `--allow-judges` and `--max-judge-cost-usd`. The checks are those of the failed result, also when the dataset has changed since. The command only names its runs. The daemon reads from its own record which runs it made, grades them, and keeps the answer, so "Check my fix" shows it as well. Each run is saved as a partial result of one case, which never decides a release.

## What changed in the code

For runs that Run Phantom started, it records the commit, whether anything was uncommitted, and one fingerprint per file that Git tracks or would add. It stores names and fingerprints, never contents, and runs no hook, filter or other program of the repository.

- A run that another process sent shows "Code version not recorded". The version is never guessed from the time.
- Files that Git ignores are not recorded. Neither are files inside a nested repository, and the list then says that it is not complete. A change of the file mode alone is not seen.
- `GET /api/evaluations/code-changes?baseline=ID&candidate=ID` compares two experiments. A side whose runs used different code has no single version.

## Hand the failure to a coding agent

**Copy fix brief** stands beside a failed case in an experiment and in the panel of **Check my fix**. It copies a short text that you can paste into a coding agent. `GET /api/evaluations/experiments/:id/cases/:caseId/fix-brief` and the MCP tool `get_fix_brief` return the same text. It names the failed check, the first wrong step, the matching step from a good run, the changed files and the command that proves the fix. It holds no text from the run, and says where to read it.
