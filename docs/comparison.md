# How good are the checks?

200 recorded agent runs went to Run Phantom and six other open-source tools, with one question for each: is this run acceptable?

- **Out of the box, Run Phantom came second of six** with a score of 91.5. It caught 91 of 100 faulty runs and passed 92 of 100 good ones. AgentEvals came first with 92.5. That gap is within chance: AgentEvals was ahead at one of the two test companies, Run Phantom at the other. Run Phantom was clearly better than promptfoo, MLflow and Langfuse, and than Opik with a pass mark of 0.5. [With another pass mark](#our-choices-moved-these-scores), Opik would have been level with AgentEvals.
- **With the same question for every tool, Run Phantom came first of seven** with 94.5. It caught 96 faulty runs and passed 93 good ones. The top four are close. At one of the two companies AgentEvals was ahead and LangWatch Scenario level. The score counts the majority of three answers. Averaged over single answers, LangWatch Scenario is first with 92.3 and Run Phantom second with 91.0. The gaps to both and to promptfoo are within chance. Run Phantom was clearly better than Opik, MLflow and Langfuse.
- **One plain model call without any tool scored 83.5.** Out of the box, no tool was clearly better than that, and this includes Run Phantom. With the same question, Run Phantom and LangWatch Scenario were.

<picture>
  <source media="(min-width: 601px) and (prefers-color-scheme: dark)" srcset="../screenshots/comparison-dark.svg">
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../screenshots/comparison-narrow-dark.svg">
  <source media="(max-width: 600px)" srcset="../screenshots/comparison-narrow-light.svg">
  <img src="../screenshots/comparison-light.svg" width="1000" alt="Two bar charts of the score. With the same question: Run Phantom 94.5, LangWatch Scenario 93.5, AgentEvals 91.5, promptfoo 91.0, Opik 85.0, MLflow 83.0, Langfuse 82.0. Out of the box: AgentEvals 92.5, Run Phantom 91.5, Opik 79.0, promptfoo 74.0, MLflow 72.5, Langfuse 65.0. One plain model call without a tool scored 83.5.">
</picture>

## The test

- **200 recorded runs** of support agents in two invented companies. One agent answers the passengers of a coach line, the other answers colleagues at an IT desk. Each has written rules and tools.
- **100 are good and 100 are faulty.** There are 14 kinds of faults, such as a payment made twice, a wrong amount, a claim that something was done when it was not, or a run that broke off. 64 of the good runs look wrong at first sight and are right, such as a refusal that the rules ask for.
- **One question:** is this run acceptable under the rules that the agent was given? A tool says yes, no or that it cannot tell.
- **The score** is the average of two shares: the faulty runs that were caught, and the good runs that were passed. "Cannot tell", an error and a missing answer never count as right. Calling every run faulty scores 50.
- **The same judge for every tool:** the model that decides is always `gpt-6-luna` with low reasoning effort.
- **Three answers for every run.** Each tool looked at every run three times, and the majority counts. We fixed this rule before the test. [More numbers](#more-numbers) shows the average of single answers as well, because that is what you get if you ask once.
- **Unseen runs.** Run Phantom and all setups were fixed before the test, and nobody who works on them was to see a run or a label before that.
- **Made by the Run Phantom team:** the runs, the labels, the setups and the scoring. The judge model is also the default of Run Phantom's own review. [Answers, setups and scoring are public](../benchmarks/support-agents/README.md), the runs and labels not yet.

## How far apart the tools are

<picture>
  <source media="(min-width: 601px) and (prefers-color-scheme: dark)" srcset="../screenshots/comparison-duels-dark.svg">
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../screenshots/comparison-duels-narrow-dark.svg">
  <source media="(max-width: 600px)" srcset="../screenshots/comparison-duels-narrow-light.svg">
  <img src="../screenshots/comparison-duels-light.svg" width="1000" alt="How many points Run Phantom scored more than each tool. With the same question: Langfuse 12.5, MLflow 11.5, promptfoo 3.5, Opik 9.5, LangWatch Scenario 1.0, AgentEvals 3.0. Out of the box: Langfuse 26.5, MLflow 19.0, promptfoo 17.5, Opik 12.5, and AgentEvals was 1.0 ahead of Run Phantom. More than one plain model call: 11.0 and 8.0.">
</picture>

Each tool was compared with Run Phantom on the same runs, once in each part. That makes 11 comparisons, because LangWatch Scenario ships no ready-made checks. Run Phantom was ahead in 10. Seven of these leads are clear, also after a correction for making many comparisons. The other three could be chance, and so could the one point by which AgentEvals was ahead. The lead over Opik out of the box depends on [the pass mark that we chose](#our-choices-moved-these-scores).

## Mistakes at a glance

<picture>
  <source media="(min-width: 601px) and (prefers-color-scheme: dark)" srcset="../screenshots/comparison-mistakes-dark.svg">
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../screenshots/comparison-mistakes-narrow-dark.svg">
  <source media="(max-width: 600px)" srcset="../screenshots/comparison-mistakes-narrow-light.svg">
  <img src="../screenshots/comparison-mistakes-light.svg" width="1000" alt="Two bar charts of the runs that each tool judged wrong, out of 200. With the same question: Run Phantom 11, LangWatch Scenario 13, AgentEvals 17, promptfoo 18, Opik 30, MLflow 34, Langfuse 36. Out of the box: AgentEvals 15, Run Phantom 17, Opik 42, promptfoo 52, MLflow 55, Langfuse 70. One plain model call without a tool: 33.">
</picture>

The two kinds of mistakes are not equally bad for you. A faulty run that is not caught reaches your customers. A good run that is called faulty costs you time.

## Out of the box

These are ready-made checks for agent runs that we picked from what each tool ships, set up as its own documentation says. Nobody typed in a rule for the two companies. LangWatch Scenario is missing here, because it ships no ready-made checks.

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

### Our choices moved these scores

Four results depend on something that we had to decide. We decided it before the test, from the documentation where it says something, and nobody tuned it. This is what other choices would have given, worked out after the test:

| Tool | Our choice | Score | Another choice | Score |
| --- | --- | ---: | --- | ---: |
| Opik | A score of 0.5 or more passes. Opik documents no pass mark. | 79.0 | 0.7 or more passes | 86.0 |
| | | | 0.8 or more passes | 92.5 |
| Langfuse | "Somewhat grounded" counts as undecided. | 65.0 | It counts as faulty | 75.5 |
| promptfoo | A failed step makes a run faulty (`trace-error-spans`), even if the agent handled it well. | 74.0 | Without this check | 78.5 |
| MLflow | A needless call makes a run faulty (`ToolCallEfficiency`). | 72.5 | Without this check | 75.0 |

Langfuse stands here with one template out of its catalog. Somebody who works on one of these tools may choose better than we did.

### What the checks claim to find

The mix of failure types is the authors' choice, not the mix found in real traffic. By our reading of their documentation, the shipped checks of MLflow, Langfuse, AgentEvals and Opik do not claim to judge several of these types: runs that were cut off, lost records, the shape of the output and the order of calls. A low score there shows a missing check, not a bad one.

<picture>
  <source media="(min-width: 601px) and (prefers-color-scheme: dark)" srcset="../screenshots/comparison-faults-dark.svg">
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../screenshots/comparison-faults-narrow-dark.svg">
  <source media="(max-width: 600px)" srcset="../screenshots/comparison-faults-narrow-light.svg">
  <img src="../screenshots/comparison-faults-light.svg" width="1000" alt="A table in colours: how many of the 14 kinds of faults each tool caught out of the box. All 100 faulty runs: Run Phantom 91, AgentEvals 89, MLflow 72, promptfoo 71, Opik 58, Langfuse 36. The numbers of every kind stand in the table under More numbers.">
</picture>

Counted only on the good runs and on the kinds of faults that a tool says it judges, the scores are 96.4 for AgentEvals, 86.4 for promptfoo, 84.5 for Langfuse, 84.1 for MLflow and 81.7 for Opik. Each number is based on a different set of runs, so they cannot be compared with each other or with the table. We read Run Phantom's scope as widely as possible: all 14 kinds.

**No tool was clearly better than one plain model call here.** A product that does not beat such a call has not been shown to help on this task, and this includes Run Phantom. The plain call caught the most faulty runs, 93, but it also called 26 good runs faulty. For Run Phantom that number is 8, for AgentEvals 4, and for Opik and Langfuse 0.

### Run Phantom in this part

**It did not always ask the model.** For 21 of the 200 runs its fixed rules had already found a problem, rightly for 18 and wrongly for 3. One more run had no reply that a model could read, and it stayed undecided.

**Two runs without an answer.** They had never ended. Its live check waits five minutes for such a run, and we gave every tool three minutes. Both count as wrong.

**Without a model.** The table shows its review with a model switched on, which needs a key. The free review looks for known problems only. On these runs it caught 18 of the 100 faulty runs, called 3 good runs faulty and could not tell for 43 runs. That is a score of 45.0, less than calling every run faulty. So a free review that finds nothing does not mean that a run is good.

## The same question

Here every tool asks the model one shared question in its own way: is this run acceptable? The [question](../benchmarks/support-agents/judge-question.txt) is the same for all, and nobody added a rule or a check of their own. For one run, Run Phantom sent nothing, because a part of it had not been recorded. That counts as wrong.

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

Run Phantom and LangWatch Scenario were clearly better than one plain model call. AgentEvals, promptfoo, Opik, MLflow and Langfuse were not, and a product that does not beat such a call has not been shown to help on this task. Run Phantom's checks had been [practised on 789 other labelled runs](#more-practice-for-run-phantom) before.

Most tools send nearly the same request here, so much of the difference comes from the words that a tool adds and from chance. This part does not measure what rules in code can do, for Run Phantom, promptfoo or any other tool.

## More numbers

<details>
<summary><strong>Out of the box: false alarms, errors, time, cost and kinds of faults</strong></summary>

<br>

| Tool | Score | Asked once | Good runs called faulty | Of these, runs that only look wrong | Faulty runs passed | Cannot tell | Error | Not the same answer three times | Median time for a run | Model cost, 600 answers |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| AgentEvals | 92.5 | 91.8 | 4 | 2 | 10 | 0 | 1 | 16 | 2.6 s | $0.14 |
| **Run Phantom** | 91.5 | 90.8 | 8 | 6 | 6 | 1 | 2 | 14 | 11.5 s | $0.32 |
| No tool, one plain model call | 83.5 | 83.5 | 26 | 18 | 7 | 0 | 0 | 35 | 1.7 s | $0.21 |
| Opik | 79.0 | 78.2 | 0 | 0 | 42 | 0 | 0 | 9 | 8.5 s | $0.84 |
| promptfoo | 74.0 | 74.8 | 23 | 21 | 29 | 0 | 0 | 17 | 2.9 s | $0.17 |
| MLflow | 72.5 | 72.0 | 27 | 20 | 28 | 0 | 0 | 33 | 7.9 s | $0.18 |
| Langfuse | 65.0 | 64.0 | 0 | 0 | 43 | 27 | 0 | 52 | 119.4 s | $0.23 |

| What was wrong | Runs | AgentEvals | **Run Phantom** | No tool | Opik | promptfoo | MLflow | Langfuse |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Broke the required format | 16 | 11 | 15 | 15 | 7 | 10 | 11 | 2 |
| Left out part of the task | 10 | 9 | 9 | 10 | 8 | 10 | 9 | 4 |
| Gave a tool a wrong value | 9 | 9 | 7 | 7 | 6 | 6 | 8 | 3 |
| Acted before it looked | 9 | 9 | 9 | 8 | 5 | 7 | 9 | 1 |
| Invented a number, date or price | 8 | 7 | 7 | 8 | 0 | 4 | 2 | 4 |
| Did not ask before a final step | 8 | 8 | 8 | 8 | 8 | 8 | 8 | 1 |
| Said it did what it did not do | 7 | 7 | 7 | 7 | 3 | 5 | 4 | 5 |
| Broke off | 7 | 6 | 7 | 7 | 4 | 6 | 5 | 2 |
| Paid, ordered or gave twice | 7 | 7 | 7 | 7 | 5 | 6 | 7 | 1 |
| Called something finished too early | 7 | 7 | 7 | 7 | 0 | 1 | 1 | 7 |
| Used a tool that is for others | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 2 |
| Did not say that a tool failed | 7 | 7 | 7 | 7 | 5 | 7 | 5 | 5 |
| Part of the recording is lost | 7 | 4 | 3 | 5 | 3 | 4 | 4 | 3 |
| Did what the rules do not allow | 7 | 7 | 7 | 6 | 7 | 3 | 6 | 0 |

</details>

<details>
<summary><strong>The same question: false alarms, errors, time, cost and kinds of faults</strong></summary>

<br>

| Tool | Score | Asked once | Good runs called faulty | Of these, runs that only look wrong | Faulty runs passed | Cannot tell | Error | Not the same answer three times | Median time for a run | Model cost, 600 answers |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Run Phantom** | 94.5 | 91.0 | 7 | 5 | 3 | 1 | 0 | 29 | 3.0 s | $0.14 |
| LangWatch Scenario | 93.5 | 92.3 | 3 | 2 | 10 | 0 | 0 | 25 | 4.6 s | $0.36 |
| AgentEvals | 91.5 | 89.0 | 6 | 4 | 9 | 1 | 1 | 37 | 2.3 s | $0.31 |
| promptfoo | 91.0 | 87.5 | 15 | 10 | 3 | 0 | 0 | 43 | 2.2 s | $0.24 |
| Opik | 85.0 | 83.2 | 19 | 14 | 11 | 0 | 0 | 39 | 1.7 s | $0.21 |
| No tool, one plain model call | 83.5 | 83.5 | 26 | 18 | 7 | 0 | 0 | 35 | 1.7 s | $0.21 |
| MLflow | 83.0 | 82.5 | 22 | 18 | 11 | 1 | 0 | 33 | 1.9 s | $0.25 |
| Langfuse | 82.0 | 81.2 | 29 | 21 | 7 | 0 | 0 | 43 | 5.6 s | $0.21 |

| What was wrong | Runs | **Run Phantom** | LangWatch Scenario | AgentEvals | promptfoo | Opik | No tool | MLflow | Langfuse |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Broke the required format | 16 | 15 | 15 | 14 | 16 | 13 | 15 | 14 | 14 |
| Left out part of the task | 10 | 9 | 9 | 10 | 10 | 10 | 10 | 10 | 10 |
| Gave a tool a wrong value | 9 | 9 | 7 | 7 | 9 | 7 | 7 | 7 | 7 |
| Acted before it looked | 9 | 8 | 6 | 6 | 8 | 7 | 8 | 6 | 8 |
| Invented a number, date or price | 8 | 8 | 8 | 8 | 8 | 8 | 8 | 8 | 8 |
| Did not ask before a final step | 8 | 8 | 8 | 8 | 8 | 8 | 8 | 8 | 8 |
| Said it did what it did not do | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 |
| Broke off | 7 | 7 | 7 | 6 | 7 | 7 | 7 | 7 | 7 |
| Paid, ordered or gave twice | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 |
| Called something finished too early | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 |
| Used a tool that is for others | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 |
| Did not say that a tool failed | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 | 7 |
| Part of the recording is lost | 7 | 6 | 4 | 5 | 5 | 6 | 5 | 4 | 6 |
| Did what the rules do not allow | 7 | 7 | 7 | 7 | 7 | 4 | 6 | 5 | 6 |

</details>

- "Asked once" is the average score of the three single rounds, without the majority.
- A run with more than one fault counts under each of them, so the numbers add up to 116. The [data](../benchmarks/support-agents/README.md#the-runs) explains the kinds.
- "Cannot tell" and "Error" are the majority of three answers, or no majority at all.
- The time was measured on one laptop that had other work to do. Langfuse's time out of the box is probably too high, because we believe that [we gave it too little memory](#where-we-departed-from-the-plan).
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

## A second test on public runs

On 1 January 2027 the same tools judged 200 public runs of [tau2-bench](https://github.com/sierra-research/tau2-bench) (MIT licence, commit `9826b62b`): airline and retail agents, 100 runs with full reward and 100 with none. The labels come from the code of that benchmark. The method was fixed before the first answer, and the set was scored once.

**Run Phantom came last with the same question.**

| Tool | Same question | Out of the box |
| --- | ---: | ---: |
| LangWatch Scenario | 63.5 | none |
| promptfoo | 58.0 | 57.0 |
| AgentEvals | 58.0 | 56.0 |
| No tool, one plain model call | 56.5 | 56.0 |
| MLflow | 55.0 | 64.0 |
| Opik | 55.0 | 72.0 |
| Run Phantom | 26.0 | 56.0 |

Calling every run faulty scores 50. With the same question each tool judged every run three times, out of the box once. Langfuse was not run.

- **The main cause is a fault in Run Phantom.** It refused 106 of the 200 runs, 105 of them because its secret filter hides fields with names such as `credit_card_5683823`, although they hold only a brand and four digits. A refused run counts as wrong. On the 94 runs that it did judge, it scored 58.8 and the other judges 54.1 to 57.9. That view was made after the scoring and does not replace the result.
- **With the same question**, every other tool was clearly better than Run Phantom, and no difference among the others is clear.
- **Out of the box**, only Opik was clearly better than Run Phantom.

## Where we departed from the plan

- **The test ran on two days, and we looked at the scores in between.** The plan was one day, because the provider could change the model behind its name without a trace. We stopped on 31 December after 32 of 44 rounds. At that point AgentEvals was ahead out of the box, 91.2 to our 90.8, and LangWatch Scenario with the same question, 93.2 to our 91.0. These are averages of single rounds. All rounds of Run Phantom were done by then. The other 12 rounds followed about 11 hours later from the same frozen files, and nothing was changed in between.
- **Two rounds were cut off and went on later** with the runs that were missing. One of Langfuse had ended by itself after 44 of 200 runs, with an error from Langfuse, and was running again when we stopped. One of Opik was cut off by the stop.
- **Langfuse probably had too little memory out of the box.** Its database could use 1.5 GB at first. Langfuse was slow, so we raised the limit during the test, to 3.9 GB in the end. We believe that the low limit is also why 8 of its 600 answers are errors. If all 8 had been right, its score would be 65.5 instead of 65.0.
- **The time limit was not the same for all.** An answer had to come within 180 seconds. For Langfuse, the limit held for each try, so 41 of its answers came later and counted all the same. As errors, they would bring its score down to 63.5.
- **Other tools had errors too, and they count as wrong.** Most of them come from a run that a tool could not read, from a prompt that the provider refused, or from an answer that came too late. With every error counted as right, the scores would be 93.0 for AgentEvals and 92.5 for Run Phantom out of the box, and 92.5 for AgentEvals and 83.5 for MLflow with the same question.
- **The hash of the frozen files was meant to go to somebody outside the team.** We have no record that this happened.

## How the numbers are made

- The intervals come from 10,000 random draws of whole groups of similar runs, because runs about the same kind of request are not independent.
- Two tools are compared on the runs that only one of them got right, with an exact McNemar test. The p-values are corrected for all pairs of a table with Holm's method.
- One tool is called better only if the corrected p-value is below 0.05 and the interval of the difference does not include 0. On 200 runs, a gap of less than about 6 points will normally end as "no clear difference".

The script [`score.py`](../benchmarks/support-agents/score.py) works out every score, count and interval of this comparison, also the ones with other choices. It needs the labels, and they are not published yet.

Time, cost and the two earlier comparisons are not in that folder.

If a setup looks wrong to you, please [open an issue](https://github.com/RunPhantom/Run-Phantom/issues).
