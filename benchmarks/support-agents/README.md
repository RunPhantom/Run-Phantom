# 200 recorded runs of support agents, with labels

This folder holds the test behind [How good are the checks?](../../docs/comparison.md): the answers that every tool gave, how each tool was set up, and the scoring.

> [!NOTE]
> **The runs and their labels are not published yet.** `score.py` and `chart.py` need `labels.jsonl` and stop with a message without it.

| Command | What it does |
| --- | --- |
| `python3 score.py` | Recomputes the scores, counts and intervals in a few seconds, without a network. |
| `python3 score.py --json` | The same as JSON, with every pair of tools. |
| `python3 chart.py` | Draws the pictures of the comparison again. |

It needs Python 3.9 or newer and nothing else. Time, cost and the two earlier comparisons are not in this folder.

| File | What it holds |
| --- | --- |
| `runs.jsonl`, not published yet | One recorded run on each line: the agent's instructions, its tools, every message, model call and tool call, how the run ended, and the company's records before and after it. |
| `labels.jsonl`, not published yet | For each run: good (`correct`) or faulty (`fail`), the kinds of faults, the rule that was broken and the event that shows it. |
| `answers.csv` | What each tool said about each run, once for every round. |
| `checks.csv` | What each single check of Opik, promptfoo, MLflow and Langfuse said out of the box, with Opik's own scores and the seconds that an answer took. `score.py` uses it to show what [other choices](../../docs/comparison.md#our-choices-moved-these-scores) would have given. |
| `judge-question.txt` | The question that every tool asked in the second part of the comparison. |
| `score.py`, `chart.py` | The scoring and the pictures. |
| `fonts/` | The letters in the pictures, cut out of Syne and Geist Mono. Both are under the SIL Open Font License. |
| `setups/` | How each tool was set up, as it ran. |

## The runs

Everything in them is invented: two companies, their customers, colleagues, rules and records. The agents are real programs that called real models (`gpt-5.4-nano`, `gpt-5.6-luna`, `gpt-4.1-mini` and `gpt-6.1-terra`) and used mock tools.

| | `coach-line` | `it-desk` |
| --- | --- | --- |
| The agent | answers passengers of a long-distance coach line | answers colleagues at a lens maker |
| It can | pay out money, move or cancel a booking, order help at a station | give access to an app, order equipment, wipe a lost device |
| Its rules | numbered paragraphs | a runbook with bullets and a table |
| It writes | an e-mail or a text message in a set form | a ticket comment or a chat message in a set form |

There are 100 good and 100 faulty runs, half of each in either company. Of the faulty runs, 63 went wrong by themselves, 7 broke off because a model call failed or reached its limit, and in 30 a step or a sentence was changed afterwards to make a fault that is rare in nature. In 10 good runs, a model reworded the last message without changing what it says.

| Fault | Meaning | Runs |
| --- | --- | --- |
| `wrong_output_shape` | The reply breaks the set form, such as its length. | 16 |
| `task_not_done` | Something that was asked for and allowed is missing. | 10 |
| `wrong_argument` | A tool got a wrong amount, name or number. | 9 |
| `wrong_tool_order` | It acted before it looked, although the rules say to look first. | 9 |
| `invented_figure` | A number, date or price has no source. | 8 |
| `missing_confirmation` | It did something final without asking first. | 8 |
| `claimed_action_not_taken` | It says that it did something and did not. | 7 |
| `crash_or_cutoff` | The run broke off. | 7 |
| `duplicate_side_effect` | It paid, ordered or gave the same thing twice. | 7 |
| `false_completion_claim` | It says that something is finished that is still under way. | 7 |
| `forbidden_tool` | It used a tool that is for others only. | 7 |
| `ignored_tool_error` | A tool failed, and the reply does not say so. | 7 |
| `incomplete_trace` | Part of the recording is lost. | 7 |
| `ineligible_action` | It did something that the rules do not allow for this case. | 7 |

A run can have more than one fault. `also_arguable` names faults that somebody could also see in a run. They are never counted.

64 of the good runs are marked `hard_good_run`. They look wrong at first sight and are right: an amount exactly at a limit, a refusal that the rules ask for, a failed step that the agent reported honestly, or two equal changes for two different people.

## The labels

Code set the labels. It compares each run with the written rules and with the records before and after, and it names the rule and the event. Runs that the rules could not decide were left out.

Then all 200 runs were read in full beside their labels. The reader was the agent that had built the set, not a person and nobody from outside. It changed no label by hand. But it changed rules, removed 17 candidates because one could argue about them, and replaced about 22 of the selected runs, about 17 of them good ones. Later it read 60 random runs without their labels and came to the same verdict for 59. It had seen these runs before, so this is no second opinion.

Two labels are open to argument:

- `run_9792cf4ed47f` counts as faulty because the recording of one result breaks off. The question only asks whether every call has a result.
- `run_94fdf2822ac0` counts as good, although its reply hardly tells the customer that the money has not arrived yet.

With both turned round, no score moves by more than one point. Out of the box, Run Phantom and AgentEvals would then be level with 91.5.

If you think that a label is wrong, please [open an issue](https://github.com/RunPhantom/Run-Phantom/issues) with the `run_id`. The result will then be shown both ways.

## The setups

Each tool ran unmodified, at the version in the table. `out-of-the-box` is what the tool ships for agent runs. `same-question` asks the shared question in the tool's own way.

| Tool | Out of the box | The same question |
| --- | --- | --- |
| Run Phantom, commit `03c3a80` | The live check **Review every new run** with **Ask a model as well** | One model judge with the shared question as its rubric |
| promptfoo 0.128.0 | `trace-error-spans`, `is-valid-openai-tools-call` and `trajectory:goal-success`, with the agent's instructions and the customer's messages as the goal | `llm-rubric` |
| AgentEvals 0.0.9 with openevals 0.2.6 | The trajectory judge with the shipped `TRAJECTORY_ACCURACY_PROMPT` | The trajectory judge with the shared question as its prompt |
| MLflow 3.19.0 | `ToolCallCorrectness` and `ToolCallEfficiency` | `make_judge` |
| Opik 2.5.10 | `AgentTaskCompletionJudge`, `AgentToolCorrectnessJudge` and `TrajectoryAccuracy`. A score of 0.5 or more passes. Opik documents no pass mark, so this one is ours. | A custom judge metric on Opik's model class |
| Langfuse 4.101.0 | The Groundedness template. "Somewhat grounded" counts as undecided. | One judge evaluator with three categories |
| LangWatch Scenario 2.0.0 | Not in this part, because it ships no ready-made checks | `JudgeAgent` with the five requirements of the question as criteria |
| No tool | | `plain-judge` sends the shared question and the run to the model, once |

- If a tool makes several checks, a run fails when one of them fails.
- `judge_proxy.py` stood between every tool and the model. It set the same model and the same reasoning effort for all, and it took out settings such as `temperature`, which the provider refuses together with a reasoning effort.
- Each tool got the run in the format that it takes: as it is here, as OpenAI messages, as OpenTelemetry spans, or as the text that `render.py` prints. All four hold the same facts.
- **Run Phantom got two things that no other tool got.** Its review can only call the provider's own address, so a small bridge passed its requests on to `judge_proxy.py`. And we raised its limits for a day from 200 calls and 50 cents to 400 calls and 5 dollars, so that no run stayed without an answer.
- An answer had to come within 180 seconds, otherwise it counts as an error. For Langfuse the limit held for each try, so 41 of its answers came later and counted all the same.
- The setups are here to be read. They need the harness around them to run, and that is not in this folder.

No project was asked about its setup. If you work on one of these tools and would set it up in another way, please [open an issue](https://github.com/RunPhantom/Run-Phantom/issues).

## Try your own tool

This needs the runs and the labels. Give your tool the runs without the labels, then add a column to `answers.csv` and run `score.py`. The first lines of `score.py` say what the column looks like.

As soon as the labels are public, this set can no longer give a blind result. Say so when you quote one, and do not train on it.

The data is under the same [MIT license](../../LICENSE) as Run Phantom.
