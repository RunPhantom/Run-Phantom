# Guides

New here? Start with [a first result in five minutes](../README.md#a-first-result-in-five-minutes).

## Capture and read runs

| Guide | Use it to |
| --- | --- |
| [Example applications](../examples/README.md) | Connect an agent in TypeScript, Python, Go or Rust. |
| [Claude Code](claude-hooks.md), [Codex](codex-hooks.md), [Cursor](cursor-hooks.md) | Record the sessions of a coding agent. |
| [Review a run](run-review.md) | Find well-known problems without writing a check, and see what filled the prompt. |
| [Replay setup](../skills/setup-agent-replay/SKILL.md) | Let Run Phantom run your agent again on a captured input. |
| [Runs in a terminal](runs-command.md) | List, search, read and compare captured runs without the app. |
| [Settings, commands and shortcuts](reference.md) | Change ports and keys, use the command line and the keyboard. |

## Evaluate

| Guide | Use it to |
| --- | --- |
| [Evaluation checks](evaluation-checks.md) | Turn a run into a case and choose what must be true. |
| [How good are the checks?](comparison.md) | See a comparison with six other tools, with its limits and all of its data. |
| [Model judges](evaluation-judges.md) | Let a model decide what code cannot, with a cost limit. |
| [Run and compare](dataset-runs.md) | Grade a dataset, repeat cases, import cases and keep them in your repository. |
| [Run cases with your own command](run-your-own-command.md) | Start any agent once per case from a terminal or CI. |
| [Prepare a local agent](dataset-execution.md) | Allow Run Phantom to send cases to an agent on your machine. |
| [Check a fix](fix-loop.md) | Run one failed input again, see what changed in the code, and hand the failure to a coding agent. |
| [Compare and decide a release](evaluation-experiments.md) | Read results, approve a baseline, regrade and use the release gate. |
| [Release reports and limits](../src/evaluations/release-gates.md) | Check saved results in CI and limit time, tokens and cost. |
| [Test a prompt](prompt-runs.md) | Send a prompt to a model for every case and compare revisions. |
| [Compare models](model-comparisons.md) | Send one saved prompt to several models. |
| [Play a conversation](evaluation-conversations.md) | Test several turns against your agent, in the app or from a terminal. |
| [Check a scenario file](evaluation-scenarios.md) | Rehearse a script or compare it with a captured conversation. |
| [Live checks and repeated errors](live-checks.md) | Check every new run and count errors that come back. |
| [Watch a dataset](../src/evaluations/monitor.md) | Compare new runs with the cases of one dataset. |
| [Repeated failures](../src/evaluations/trial-matrix.md) | See which cases fail only sometimes. |
| [Score distributions](../src/evaluations/distributions.md) | Read scores and measurements over several experiments. |
| [Review queues](local-review-queues.md) | Collect runs for people to review. |
| [External reports](evidence-workspace.md) | Attach test reports from other tools. |
| [Evaluation rules in detail](../src/evaluations/README.md) | Look up exactly when a check passes, fails or cannot decide. |

## Verify an application

| Guide | Use it to |
| --- | --- |
| [Application verification](../src/verification/README.md) | Check what a connected web application really did. |
| [Trusted browser](trusted-browser.md) | Check in a browser that Run Phantom controls. |
| [Semantic snapshots](semantic-snapshots.md) | Compare what a page shows before and after a change. |
| [Response evidence](verification-business-evidence.md), [state adapters](verification-store-adapters.md), [performance](verification-performance.md) | Add more evidence to a verification. |

## Work together

| Guide | Use it to |
| --- | --- |
| [Team service](../src/team/README.md) | Share projects with roles, notes and saved checks. |
| [Project review queues](team-review-queues.md) | Review and approve examples in a shared project. |
| [Agent versions](../src/agent-definitions.md) | See which prompt and settings a run used. |
| [Evidence import](evidence-import.md) | Look up the exact format and rules for imported reports. |
