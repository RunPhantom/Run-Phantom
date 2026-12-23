# Fix loop

Three connected features for one failed run: check the fix, see what changed in the code, and hand the failure to a coding agent.

## Fix check

"Check my fix" on a failed run sends the same input to the registered replay agent again, five times by default, and lets the checks decide.

| Answer | Meaning |
|---|---|
| Fixed 5 of 5 | Every run was graded and passed |
| Still failing 2 of 5 | At least one run failed, and it is not known to be another failure |
| Fails differently 1 of 5 | The original check passes now, and every failure is another one |
| Could not check | At least one run has no usable evidence, or the code changed while the runs were going |

- It needs at least one check that failed on the original run. A run that ends without an error proves nothing.
- It needs an agent that is registered for replay, and a run with a recorded model call. For any other agent, the panel, the command and the brief name the command for the terminal below.
- It leaves out the recorded system prompt, system messages and model options. The agent must use its own when they are absent. Otherwise a changed prompt would never be tested.
- It uses the code on disk. Run Phantom cannot see what an agent process loaded earlier, so restart one that does not reload changes.
- Runs go one after another. It stops when a run leaves no trace, when the agent runs out of time, or when a file is written, even if the edit is taken back. A file that the agent writes itself belongs in `.gitignore`.
- A run that the agent did not finish can prove a failure but never a pass, because it may have stopped before the mistake. The same holds for a run whose trace ends in an error, whose last model call failed, whose reply was cut off or is empty, whatever the agent answered.
- A run that existed before the call, or that shares its ID with a second trace, does not count.
- It waits for late steps and grades a run again when they arrive. When steps arrive after the answer, that run counts as unknown. A model judge answers once per run and stays inside the call and cost limits that were agreed. A check with several requirements that now breaks another one counts as a different failure. When the judge gives no answer, the agent is not run again, and the result names the judge as the reason. The same holds when the cost limit cannot pay for another answer.
- An answer belongs to one failed case. A run that failed several cases is not called fixed while one of them is open.
- It never switches a branch and never changes the release gate.
- Only one check runs at a time. The newest 100 results are kept. A request keeps its identity after its result is removed, so it cannot run twice. A result keeps the values that the checks compared. Deleting the original run deletes them. Deleting a repeat deletes what its checks read, and keeps its verdict.

`runphantom eval prove --experiment ID --case ID` does the same from a terminal and exits with 0 only when every run passed, 1 when it still fails, and 2 when nothing was decided. It asks a person first, or needs `--allow-side-effects`.

Without a registered agent, put the command that starts yours after `--`:

```bash
runphantom eval prove --experiment ID --case ID -- bun agent.ts
```

It starts that command once per run in the terminal, under the [contract, consent and cost rules](../../docs/run-your-own-command.md) of `runphantom eval exec`. `--stop-after-usd`, `--call-timeout` and `--trace-wait` work as they do there, and a model judge always needs `--allow-judges` and `--max-judge-cost-usd`. The checks are those of the failed result, also when the dataset has changed since. The command only names its runs. The daemon reads from its own record which runs it made, grades them, and keeps the answer, so "Check my fix" shows it as well. Each run is saved as a partial result of one case, which never decides a release.

## What changed in the code

For runs that Run Phantom started, `code-version.ts` records the commit, whether anything was uncommitted, and one fingerprint per file that Git tracks or would add. It stores names and fingerprints, never contents, and runs no hook, filter or other program of the repository.

- A run that another process sent shows "Code version not recorded". The version is never guessed from the time.
- Files that Git ignores are not recorded. Neither are files inside a nested repository, and the list then says that it is not complete. A change of the file mode alone is not seen.
- `GET /api/evaluations/code-changes?baseline=ID&candidate=ID` compares two experiments. A side whose runs used different code has no single version.

## Fix brief

"Copy fix brief", `GET /api/evaluations/experiments/:id/cases/:caseId/fix-brief` and the MCP tool `get_fix_brief` return the same text: the failed check, the first wrong step, the matching step from a good run, the changed files and the command that proves the fix. It holds no text from the run, and says where to read it.
