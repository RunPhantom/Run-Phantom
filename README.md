<p align="center">
  <img src="./app/public/favicon.svg" width="72" height="72" alt="">
</p>

<h1 align="center">Run Phantom</h1>

<p align="center"><strong>See the run. Find the reason.</strong></p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#a-first-result-in-five-minutes">First result</a> ·
  <a href="#the-daily-journey">Daily journey</a> ·
  <a href="#connect-your-agent">Connect your agent</a> ·
  <a href="./docs/README.md">Guides</a> ·
  <a href="./LICENSE">MIT license</a>
</p>

Run Phantom shows what an AI agent did, step by step, and helps you make sure
that a mistake you fixed stays fixed. It is for people who build agents that
call models and tools.

Your agent sends its trace, which is the record of one run, to Run Phantom on
your computer. You see the prompts, model calls, tool calls, errors, time,
tokens and estimated cost. You can turn a bad run into a test case, run the case
again after a change, and stop a release that fails it.

Everything is stored in one SQLite file on your machine. You need no account.
Capturing, searching and checking runs also need no API key.

![A run in Run Phantom. The header says which tool failed and why. Below it, each model call and tool call has a bar on a time line, and a panel shows the error, input and output of the failed step](./screenshots/run-detail.webp)

<p align="center"><sub>Simulated data, as in every picture on this page.</sub></p>

## Install

You need Git and [Bun](https://bun.sh) 1.4.0 or newer.

```bash
git clone https://github.com/RunPhantom/Run-Phantom.git
cd Run-Phantom
bun install --frozen-lockfile
bun run dev
```

Open **[http://localhost:5948](http://localhost:5948)**. Stop it with `Ctrl+C`.
Traces go to `http://127.0.0.1:5947/v1/traces`.

To use the `runphantom` command in the folder of your own agent, build it once
on macOS or Linux:

```bash
bun run install:local --install-dir="$HOME/.local/bin"
export PATH="$HOME/.local/bin:$PATH"   # add this line to your shell configuration
runphantom                             # starts Run Phantom and opens http://localhost:5947
```

Stop `bun run dev` before you start `runphantom`, because both use port 5947.

To update, get the new source and build it again. Your runs, cases and settings
are kept.

```bash
runphantom stop
git pull
bun install --frozen-lockfile
bun run install:local --install-dir="$HOME/.local/bin"
runphantom
```

To remove it, run `runphantom uninstall`. It asks first, and `--dry-run` only
lists what would go. Your runs stay unless you add `--wipe`.

Without the installed command, for example on Windows, run `bun run build` once
in the Run Phantom folder. Then write `bun /path/to/Run-Phantom/src/index.ts`
instead of `runphantom`, in the folder of your own agent.

## A first result in five minutes

This uses the built-in sample runs. It needs no key and calls no model.

1. Start Run Phantom, open **Connect an agent** and choose **Load sample runs**.
   The samples play for a few seconds.
2. Open **Runs** and select the run of `code_review_agent` that says
   **1 tool error**. The header names the step that failed: `run_tests`.
3. Choose **Create regression case**. Run Phantom copies the input and suggests
   checks from what went wrong. **Failed** is right here: the case catches the
   mistake.
4. Choose **Save case**. You now have a dataset with one test case. When your own
   agent gets the same input, Run Phantom can tell you whether it does better.

Then [connect your agent](#connect-your-agent) and do the same with a real run.

## The daily journey

### 1. Capture a run

Run your agent as usual. Each run appears in **Runs** as it happens, with its
status, model, time, tokens, cost and errors. **Home** shows the last hour, day,
week or month and lists the runs that need a look.

![The Home page with the number of runs, the error rate, time, tokens and cost of the last day, a chart of runs per hour, and a list of errors that need a look](./screenshots/home.webp)

### 2. Find what went wrong

Open a run. The header names the failed step. **Span Tree** shows every step on
a time line, and a selected step shows its error, input and output.
**Review run** looks for known problems, such as a reply that says something
worked although the tool failed. **What filled the prompt** shows which text took
up the space in each model call. See [Review a run](./docs/run-review.md).

### 3. Turn it into a check

Choose **Create regression case**. A case is one input with the checks that a
good run must pass, such as "`issue_refund` is called at most once for each
order". Every check except a model judge shows at once whether it passes on this
run. Cases are kept in a dataset. See [Evaluation checks](./docs/evaluation-checks.md).

![A regression case made from a run. The left side shows the tool calls of the run, the right side shows two checks that failed on it](./screenshots/create-case.webp)

### 4. Repeat it

Change your agent and run the cases again. Choose what fits:

| You want to | Use |
| --- | --- |
| Repeat one failed run after a fix | **Check my fix**, on a run that failed or on a failed case in an experiment. Your agent needs a one-time setup. See [Check a fix](./docs/fix-loop.md). |
| Run all cases with a command | `runphantom eval exec support-agent.json -- bun agent.ts`. See [Run cases with your own command](./docs/run-your-own-command.md). |
| Grade all cases on the page | **Run and compare** on the dataset. It takes the newest captured run with the same input, or sends each case to your agent. See [Run and compare](./docs/dataset-runs.md). |
| Test a prompt without the agent | **Run on a dataset** on a prompt. See [Test a prompt](./docs/prompt-runs.md). |
| Repeat a talk with several turns | **Conversations**. See [Play a conversation](./docs/evaluation-conversations.md). |

Agents do not always answer in the same way, so you can run each case up to ten
times. If a case still fails, **Copy fix brief** gives a coding agent the failed
check, the first wrong step and the command that proves the fix. Repeating a run
calls your real agent. It can cost money and change data, so Run Phantom asks
first.

### 5. Compare

An experiment is the result of one pass over a dataset. **Compare** puts two of
them side by side and shows which cases got worse, which were fixed, and the
first step that differs. **Approve as baseline** makes a good result the one
that later results are compared with. Without one, the last full result is used.

![Two experiments compared. The release gate says Blocked because of two regressions, and the first regression shows which check failed](./screenshots/compare.webp)

### 6. Gate a release

The release gate answers one question: may this version go out? The same answer
appears on the page, in the report and as an exit code:

```bash
runphantom eval exec support-agent.json --allow-side-effects -- bun agent.ts
```

Your command gets the input of a case on standard input. It must record that
text as the input of its trace and send the trace before it ends. See
[what your command receives](./docs/run-your-own-command.md#what-your-command-receives).

| Exit code | Meaning |
| --- | --- |
| `0` | The gate passed. |
| `1` | Blocked. A case failed, got worse or could not be checked. |
| `2` | No decision, for example because an argument is wrong or only some cases ran. |

`support-agent.json` is the dataset file that you download from the dataset page
and keep in your repository. In CI, Run Phantom has to run on the same machine:
start it with `runphantom start` first. See
[Decide a release](./docs/evaluation-experiments.md#the-release-gate).

| Command | What it does |
| --- | --- |
| `runphantom eval exec` | Starts your own command once per case and decides the release. |
| `runphantom eval run` | Sends the cases to a [registered local agent](./docs/dataset-execution.md) and decides the release. |
| `runphantom eval sync` | Compares a dataset file with the saved dataset, and saves it with `--apply`. |
| `runphantom eval baseline` | Saves the approved baseline beside a dataset file, with `--apply`. |
| `runphantom eval prove` | Runs one failed case again and says whether it is fixed. |
| `runphantom eval play` | Plays a [saved conversation](./docs/evaluation-conversations.md) against a registered local agent, up to ten times. |

`--baseline file` compares with an approved baseline that is
[kept in your repository](./docs/dataset-runs.md#keep-the-approved-baseline-in-your-repository),
so CI and every colleague get the same decision. `--baseline approved` uses the one
of this machine. Without either, every case must pass.

`bun scripts/check-evaluation.ts`, in the Run Phantom folder, checks results that
are already saved and [limits time, tokens and cost](./src/evaluations/release-gates.md).

After the release, [live checks](./docs/live-checks.md) apply such checks, except
model judges, to every new run and count errors that repeat.

## Connect your agent

Run Phantom reads OpenTelemetry traces over HTTP. OpenTelemetry is an open
standard, and many agent libraries can already send it. Point the exporter at
your machine:

```bash
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:5947/v1/traces
```

It reads the OpenTelemetry GenAI and OpenInference names for model and tool
calls. Turn on message content in your instrumentation if you want to see
prompts and replies, and send the last trace before a short program ends.

**Connect an agent** in the app has ready snippets for TypeScript, Python,
OpenTelemetry, curl and coding agents such as
[Claude Code](./docs/claude-hooks.md), [Codex](./docs/codex-hooks.md) and
[Cursor](./docs/cursor-hooks.md). **Send a test span** shows whether the
connection works.

To see a real agent with tools, run the bundled example in a second terminal. It
calls the provider you choose, and one question costs well under a cent with the
default model:

```bash
cd examples/tool-agent
export OPENAI_API_KEY=...   # or ANTHROPIC_API_KEY or GEMINI_API_KEY
bun agent.ts --provider openai --prompt "Where is order A1002?"
```

The [examples](./examples/README.md) also cover Python, Go and Rust.

## Privacy

- Run Phantom listens on `127.0.0.1` and keeps its data in `~/.runphantom/`. It
  sends no usage data.
- Your runs, prompts and notes leave your machine only when you use a feature
  that sends them, and **Settings** lists each of these features. The Playground
  sends your prompt as soon as you press **Run**. A model judge or a review by a
  model shows what is sent and asks first.
- If you add an Anthropic key, opening a run asks Anthropic for its list of
  models. This request holds nothing from the run.
- Provider keys stay in the local service. The page never gets a saved key back.
- Traces can hold private text. Review a download before you share it.

## Shared projects

Team mode gives colleagues one place for traces, notes and checks. It runs as a
**separate service with its own database**.

```bash
bun run build
bun src/index.ts team serve
```

Open **[http://127.0.0.1:5949/team](http://127.0.0.1:5949/team)**. On first launch,
read the setup code from `~/.runphantom/team/bootstrap.code`, create the owner
account, and create a project.

| Role | Project access |
| --- | --- |
| **Viewer** | Inspect traces, notes, metrics, and saved checks. |
| **Editor** | Viewer access, plus authored notes and deterministic checks. |
| **Admin** | Editor access, plus members, invitations, ingestion keys, and audit history. |

Project ingestion keys grant write-only trace ingestion. Saved checks retain
frozen evidence and results even when the original live trace changes or is
deleted. Local replay and machine commands stay in the local debugger process.

For network sharing, configure a dedicated HTTPS origin and explicitly trusted
reverse-proxy peers. The [team service guide](./src/team/README.md) covers the
exporter endpoint, setup codes, roles, deployment, backups, and storage limits.

## More

| | |
| --- | --- |
| [All guides](./docs/README.md) | Guides for capture, evaluation, verification and shared projects. |
| [Settings, commands and shortcuts](./docs/reference.md) | Ports, provider keys, the command line and the keyboard. |
| [Changelog](./CHANGELOG.md) | What changed. There is no tagged release yet. |
| [Contributing](./CONTRIBUTING.md) | How to set up the repository and run its checks. Good first tasks are labelled [`good first issue`](https://github.com/RunPhantom/Run-Phantom/labels/good%20first%20issue). |
| [Discussions](https://github.com/RunPhantom/Run-Phantom/discussions) | Questions and ideas. |
| [Security](./SECURITY.md) | How to report a security problem in private. |
| [Credits](./CREDITS.md), [notices](./THIRD_PARTY_NOTICES.md), [research](./RESEARCH.md) | Licences and background. |

## License

Run Phantom is owned and maintained by **Divyam Talwar** and released under the
[MIT license](./LICENSE). Keep its copyright and permission notice in copies and
substantial portions of the software.
