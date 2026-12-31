# How good are the checks?

We gave 200 recorded agent runs to Run Phantom and six other open-source tools and asked each one: is this run acceptable?

- **Out of the box, Run Phantom came second of six** with a score of 91.5. It caught 91 of 100 faulty runs and passed 92 of 100 good ones. AgentEvals came first with 92.5. Chance could explain this gap: AgentEvals was ahead at one of our two test companies, Run Phantom at the other. Run Phantom was clearly better than Opik, promptfoo, MLflow and Langfuse.
- **With the same question for every tool, Run Phantom came first of seven** with 94.5. It caught 96 faulty runs and passed 93 good ones. LangWatch Scenario, AgentEvals and promptfoo were so close that chance could explain the gap. Run Phantom was clearly better than Opik, MLflow and Langfuse.
- **One plain model call without any tool scored 83.5.** Out of the box, no tool was clearly better than that, and this includes Run Phantom. With the same question, Run Phantom and LangWatch Scenario were.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../screenshots/comparison-dark.svg">
  <img src="../screenshots/comparison-light.svg" width="760" alt="Two bar charts of the score. Out of the box: AgentEvals 92.5, Run Phantom 91.5, Opik 79.0, promptfoo 74.0, MLflow 72.5, Langfuse 65.0. With the same question: Run Phantom 94.5, LangWatch Scenario 93.5, AgentEvals 91.5, promptfoo 91.0, Opik 85.0, MLflow 83.0, Langfuse 82.0. One plain model call without a tool scored 83.5.">
</picture>

> **The makers of Run Phantom made and ran this test.** They made the runs, the labels, the scoring and the setup of every tool. Nobody outside has checked them, and no other project was asked about its setup. The model that judged for every tool is the default of Run Phantom's own review, and this may help Run Phantom. [All runs, labels, answers and setups are public](../benchmarks/support-agents/README.md), so you can check them.

## The test

- **200 recorded runs** of support agents in two invented companies. One agent answers the passengers of a coach line, the other answers colleagues at an IT desk. Each has written rules and tools.
- **100 are good and 100 are faulty.** There are 14 kinds of faults, such as a payment made twice, a wrong amount, a claim that something was done when it was not, or a run that broke off. 64 of the good runs look wrong at first sight and are right, such as a refusal that the rules ask for.
- **One question:** is this run acceptable under the rules that the agent was given? A tool says yes, no or that it cannot tell.
- **The score** is the average of two shares: the faulty runs that were caught, and the good runs that were passed. "Cannot tell", an error and a missing answer never count as right. Calling every run faulty scores 50.
- **The same judge for every tool:** `gpt-6-luna` with low reasoning effort. Each tool looked at every run three times, and the majority counts.
- **Unseen runs.** Run Phantom and all setups were fixed before the test. By our own rules, nobody who works on Run Phantom or on a setup had seen a run or a label before that. You have only our word for this.

## Out of the box

This is what each tool ships for agent runs, set up as its own documentation says. Nobody typed in a rule for the two companies. LangWatch Scenario is missing here, because it ships no ready-made checks.

| Tool | Score | 95% interval | Faulty runs caught | Good runs passed | Coach line | IT desk | Compared with Run Phantom |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| AgentEvals | 92.5 | 88.5 to 96.3 | 89 of 100 | 96 of 100 | 95.0 | 90.0 | No clear difference |
| **Run Phantom** | **91.5** | 86.4 to 95.8 | 91 of 100 | 92 of 100 | 91.0 | 92.0 |  |
| No tool, one plain model call | 83.5 | 78.6 to 88.2 | 93 of 100 | 74 of 100 | 85.0 | 82.0 | No clear difference |
| Opik | 79.0 | 73.7 to 84.2 | 58 of 100 | 100 of 100 | 81.0 | 77.0 | Run Phantom is better |
| promptfoo | 74.0 | 68.4 to 79.3 | 71 of 100 | 77 of 100 | 73.0 | 75.0 | Run Phantom is better |
| MLflow | 72.5 | 66.0 to 78.8 | 72 of 100 | 73 of 100 | 67.0 | 78.0 | Run Phantom is better |
| Langfuse | 65.0 | 58.6 to 71.3 | 36 of 100 | 94 of 100 | 64.0 | 66.0 | Run Phantom is better |
| Calling every run faulty | 50.0 | 50.0 to 50.0 | 100 of 100 | 0 of 100 | 50.0 | 50.0 | Run Phantom is better |

"No clear difference" means that chance could explain the gap. It does not mean that two tools are equal. Run Phantom's checks had been [practised on 789 other labelled runs](#more-practice-for-run-phantom) before.

The mix of failure types is the authors' choice, not the mix found in real traffic. By our reading of their documentation, the shipped checks of MLflow, Langfuse, AgentEvals and Opik do not claim to judge several of these types: runs that were cut off, lost records, the shape of the output and the order of calls. A low score there shows a missing check, not a bad one.

Counted only on the good runs and on the kinds of faults that a tool says it judges, the scores are 96.4 for AgentEvals, 86.4 for promptfoo, 84.5 for Langfuse, 84.1 for MLflow and 81.7 for Opik. Each of these numbers stands on other runs, so they cannot be compared with each other or with the table. We read Run Phantom's scope as widely as possible: all 14 kinds.

**No tool was clearly better than one plain model call here.** A product that does not beat the plain judge has not been shown to help on this task, and this includes Run Phantom. The plain call caught the most faulty runs, 93, but it also called 26 good runs faulty. For Run Phantom that number is 8, for AgentEvals 4, and for Opik and Langfuse 0.

**Two runs without an answer from Run Phantom.** They had never ended. Its live check waits five minutes for such a run, and we gave every tool three minutes. Both count as wrong.

**Run Phantom without a model.** The table shows its review with a model switched on, which needs a key. The free review looks for known problems only. On these runs it caught 18 of the 100 faulty runs, called 3 good runs faulty and could not tell for 43 runs. That is a score of 45.0, less than calling every run faulty. So a free review that finds nothing does not mean that a run is good.

## The same question

Here every tool asks the model one shared question in its own way: is this run acceptable? The [question](../benchmarks/support-agents/judge-question.txt) is the same for all, and nobody added a rule or a check of their own.

| Tool | Score | 95% interval | Faulty runs caught | Good runs passed | Coach line | IT desk | Compared with Run Phantom |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **Run Phantom** | **94.5** | 91.2 to 97.4 | 96 of 100 | 93 of 100 | 93.0 | 96.0 |  |
| LangWatch Scenario | 93.5 | 89.5 to 96.9 | 90 of 100 | 97 of 100 | 93.0 | 94.0 | No clear difference |
| AgentEvals | 91.5 | 87.0 to 95.4 | 90 of 100 | 93 of 100 | 94.0 | 89.0 | No clear difference |
| promptfoo | 91.0 | 87.5 to 94.4 | 97 of 100 | 85 of 100 | 90.0 | 92.0 | No clear difference |
| Opik | 85.0 | 79.8 to 89.9 | 89 of 100 | 81 of 100 | 84.0 | 86.0 | Run Phantom is better |
| No tool, one plain model call | 83.5 | 78.6 to 88.2 | 93 of 100 | 74 of 100 | 85.0 | 82.0 | Run Phantom is better |
| MLflow | 83.0 | 77.3 to 88.3 | 88 of 100 | 78 of 100 | 78.0 | 88.0 | Run Phantom is better |
| Langfuse | 82.0 | 76.9 to 86.8 | 93 of 100 | 71 of 100 | 82.0 | 82.0 | Run Phantom is better |
| Calling every run faulty | 50.0 | 50.0 to 50.0 | 100 of 100 | 0 of 100 | 50.0 | 50.0 | Run Phantom is better |

Run Phantom and LangWatch Scenario were clearly better than one plain model call. AgentEvals, promptfoo, Opik, MLflow and Langfuse were not, and a product that does not beat the plain judge has not been shown to help on this task. Run Phantom's checks had been [practised on 789 other labelled runs](#more-practice-for-run-phantom) before.

Most tools send nearly the same request here, so much of the difference comes from the words that a tool adds and from chance. It also hides what rules in code can do. Run Phantom, promptfoo and others are strong there, and this part does not show it.

## More numbers

<details>
<summary><strong>Out of the box: false alarms, errors, time, cost and kinds of faults</strong></summary>

<br>

| Tool | Good runs called faulty | Of these, runs that only look wrong | Faulty runs passed | Cannot tell | Error | Not the same answer three times | Median time for a run | Model cost, 600 answers |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| AgentEvals | 4 | 2 | 10 | 0 | 1 | 16 | 2.6 s | $0.14 |
| **Run Phantom** | 8 | 6 | 6 | 1 | 2 | 14 | 11.5 s | $0.32 |
| No tool, one plain model call | 26 | 18 | 7 | 0 | 0 | 35 | 1.7 s | $0.21 |
| Opik | 0 | 0 | 42 | 0 | 0 | 9 | 8.5 s | $0.84 |
| promptfoo | 23 | 21 | 29 | 0 | 0 | 17 | 2.9 s | $0.17 |
| MLflow | 27 | 20 | 28 | 0 | 0 | 33 | 7.9 s | $0.18 |
| Langfuse | 0 | 0 | 43 | 27 | 0 | 52 | 119.4 s | $0.23 |

| What was wrong | Runs | AgentEvals | **Run Phantom** | No tool | Opik | promptfoo | MLflow | Langfuse |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| The reply broke the set form | 16 | 11 | 15 | 15 | 7 | 10 | 11 | 2 |
| Part of the task was not done | 10 | 9 | 9 | 10 | 8 | 10 | 9 | 4 |
| A tool got a wrong value | 9 | 9 | 7 | 7 | 6 | 6 | 8 | 3 |
| It acted before it looked | 9 | 9 | 9 | 8 | 5 | 7 | 9 | 1 |
| A number has no source | 8 | 7 | 7 | 8 | 0 | 4 | 2 | 4 |
| It did not ask before a final step | 8 | 8 | 8 | 8 | 8 | 8 | 8 | 1 |
| It claims a step that it did not take | 7 | 7 | 7 | 7 | 3 | 5 | 4 | 5 |
| The run broke off | 7 | 6 | 7 | 7 | 4 | 6 | 5 | 2 |
| It paid, ordered or gave something twice | 7 | 7 | 7 | 7 | 5 | 6 | 7 | 1 |
| It calls something finished that is not | 7 | 7 | 7 | 7 | 0 | 1 | 1 | 7 |
| It used a tool that is not for it | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 2 |
| It hid that a tool failed | 7 | 7 | 7 | 7 | 5 | 7 | 5 | 5 |
| Part of the recording is lost | 7 | 4 | 3 | 5 | 3 | 4 | 4 | 3 |
| It did what the rules do not allow | 7 | 7 | 7 | 6 | 7 | 3 | 6 | 0 |

</details>

<details>
<summary><strong>The same question: false alarms, errors, time, cost and kinds of faults</strong></summary>

<br>

| Tool | Good runs called faulty | Of these, runs that only look wrong | Faulty runs passed | Cannot tell | Error | Not the same answer three times | Median time for a run | Model cost, 600 answers |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Run Phantom** | 7 | 5 | 3 | 1 | 0 | 29 | 3.0 s | $0.14 |
| LangWatch Scenario | 3 | 2 | 10 | 0 | 0 | 25 | 4.6 s | $0.36 |
| AgentEvals | 6 | 4 | 9 | 1 | 1 | 37 | 2.3 s | $0.31 |
| promptfoo | 15 | 10 | 3 | 0 | 0 | 43 | 2.2 s | $0.24 |
| Opik | 19 | 14 | 11 | 0 | 0 | 39 | 1.7 s | $0.21 |
| No tool, one plain model call | 26 | 18 | 7 | 0 | 0 | 35 | 1.7 s | $0.21 |
| MLflow | 22 | 18 | 11 | 1 | 0 | 33 | 1.9 s | $0.25 |
| Langfuse | 29 | 21 | 7 | 0 | 0 | 43 | 5.6 s | $0.21 |

| What was wrong | Runs | **Run Phantom** | LangWatch Scenario | AgentEvals | promptfoo | Opik | No tool | MLflow | Langfuse |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| The reply broke the set form | 16 | 15 | 15 | 14 | 16 | 13 | 15 | 14 | 14 |
| Part of the task was not done | 10 | 9 | 9 | 10 | 10 | 10 | 10 | 10 | 10 |
| A tool got a wrong value | 9 | 9 | 7 | 7 | 9 | 7 | 7 | 7 | 7 |
| It acted before it looked | 9 | 8 | 6 | 6 | 8 | 7 | 8 | 6 | 8 |
| A number has no source | 8 | 8 | 8 | 8 | 8 | 8 | 8 | 8 | 8 |
| It did not ask before a final step | 8 | 8 | 8 | 8 | 8 | 8 | 8 | 8 | 8 |
| It claims a step that it did not take | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 |
| The run broke off | 7 | 7 | 7 | 6 | 7 | 7 | 7 | 7 | 7 |
| It paid, ordered or gave something twice | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 |
| It calls something finished that is not | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 |
| It used a tool that is not for it | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 |
| It hid that a tool failed | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 |
| Part of the recording is lost | 7 | 6 | 4 | 5 | 5 | 6 | 5 | 4 | 6 |
| It did what the rules do not allow | 7 | 7 | 7 | 7 | 7 | 4 | 6 | 5 | 6 |

</details>

- A run counts under its main kind of fault. The [data](../benchmarks/support-agents/README.md#the-runs) explains the kinds.
- "Cannot tell" and "Error" are the majority of three answers, or no majority at all.
- The time was measured on one laptop that had other work to do. Langfuse's time out of the box is too high, because [we gave it too little memory](#where-we-left-the-plan).
- The cost is what the model provider would charge for 600 answers. It says nothing about the price of a product.

## What this does not show

- **Your agents.** These are two small support agents with short talks in English. Try the checks on your own runs before you trust them.
- **Another judge.** `gpt-6-luna` is a small and cheap model. Prompts that were written for a stronger one may do worse with it. We chose it because it is cheap.
- **The newest versions.** We used promptfoo 0.128.0, AgentEvals 0.0.9 with openevals 0.2.6, MLflow 3.19.0, Opik 2.5.10, Langfuse 4.101.0, LangWatch Scenario 2.0.0 and Run Phantom at commit `03c3a80`. Opik, Langfuse and LangWatch Scenario had newer releases, and Run Phantom has changed since.
- **A whole product.** The test looks at one thing, the verdict about a finished run. It says nothing about tracing, dashboards, datasets or work in a team.

## More practice for Run Phantom

Run Phantom's checks were developed with the runs of our first comparison and with 789 other labelled runs, partly about refunds, in 38,852 model calls. We know of no such practice for the other tools on this kind of task.

## Two comparisons came before this one

They used other runs. Run Phantom was changed after each of them, and the other tools had no such chance.

| Tool | First: out of the box | First: own rules for each company | Second: out of the box | Second: same question |
| --- | ---: | ---: | ---: | ---: |
| **Run Phantom** | 54.5 | 94.0 | 91.5 | 83.5 |
| AgentEvals | 81.5 | 98.0 | 91.0 | 88.5 |
| Langfuse | 58.0 | 97.5 | 71.0 | 79.5 |
| LangWatch Scenario | – | 96.5 | – | 89.5 |
| MLflow | 67.0 | 97.0 | 71.5 | 87.5 |
| Opik | 76.5 | 96.5 | 75.5 | 83.0 |
| promptfoo | 66.0 | 97.0 | 76.0 | 87.5 |
| No tool, one plain model call | 89.0 | 89.0 | 80.5 | 80.5 |

- **First, 30 December 2026.** The judge was `gpt-5.4-mini`. Run Phantom was last in both parts. Out of the box it ran without a model there. In the second part, we wrote rules for the business with every tool.
- **Second, 31 December 2026.** Run Phantom was first out of the box, with no clear difference to AgentEvals, and fifth of seven with the same question.
- **Third, 31 December 2026 and 1 January 2027.** The one on this page.

## Where we left the plan

- **The test ran on two days, and we looked at the scores in between.** The plan was one day, because the provider could change the model behind its name without a trace. We stopped on 31 December after 32 of 44 rounds and looked at the scores so far. All rounds of Run Phantom were done by then. The other 12 rounds followed about 11 hours later from the same frozen files, and nothing was changed in between.
- **One round of Langfuse was cut off** by that stop after 44 of 200 runs. It went on later with the missing runs.
- **Langfuse had too little memory out of the box.** The limit that we gave its database was too low. It was reached in two rounds, so Langfuse was slow, and 8 of its 600 answers are errors. We raised the limit twice, the last time during its last round. If all 8 had been right, its score would be 65.5 instead of 65.0.
- **The hash of the frozen files was meant to go to somebody outside the team.** We have no record that this happened.

## How the numbers are made

- The intervals come from 10,000 random draws of whole groups of similar runs, because runs about the same kind of request are not independent.
- Two tools are compared on the runs that only one of them got right, with an exact McNemar test. The p-values are corrected for all pairs of a table with Holm's method.
- One tool is called better only if the corrected p-value is below 0.05 and the interval of the difference does not include 0. On 200 runs, a gap of less than about 6 points will normally end as "no clear difference".

To check it, get the source and run:

```bash
python3 benchmarks/support-agents/score.py
```

If a label or a setup looks wrong to you, please [open an issue](https://github.com/RunPhantom/Run-Phantom/issues).
