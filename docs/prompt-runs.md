# Test a prompt on a dataset

You can send a saved prompt to a model once for every case of a dataset and
check the answers. This tests the prompt and the model only. Your agent and its
tools do not run.

## Prepare

1. Write the prompt in **Prompts** and save it. Use `{{question}}` for a part
   that changes. Every save makes a new revision, and old revisions never
   change.
2. Have a dataset with at least one case. Checks on the response work best here.
   Checks on tools and on results from your own code show **Could not check**,
   because a prompt runs neither.
3. Add a key for the provider in **Settings**, and allow spending when you start
   Run Phantom. The limit is zero without it:

```bash
RUNPHANTOM_COMPARISON_OPENAI_BUDGET_USD=1 runphantom serve
```

For Claude models the variable is `RUNPHANTOM_COMPARISON_ANTHROPIC_BUDGET_USD`.
[Model comparisons](model-comparisons.md) use the same limit. It is a total for
each provider and counts everything already spent on both and on a model that
plays the user. A restart does not reset it, so raise the number when it is used
up.

## Run it

Open the prompt and choose **Run on a dataset**.

1. Choose the dataset and say what fills each variable: the case input, one
   field of a JSON input, or the same text for every case.
2. Choose the model, the longest answer and the temperature.
3. Read **What will be sent**. It shows the number of calls, their highest price
   and the first filled prompts exactly as the model gets them.
4. Set a cost limit and choose **Send prompts**. The button names the number.

If a check uses a [model judge](evaluation-judges.md), you allow its calls and
set its limit separately.

The highest price of a call is reserved before the call is sent. When the next
call no longer fits into your limit, the remaining cases are not sent. If the
connection is lost while you start, choose **Find the run**. It finds the run
instead of paying twice.

Each answer is saved as a run, and the checks make an experiment. Choose **Open
results** to read it.

## Compare two revisions

Change the prompt, save it, and run the new revision on the same dataset. Then
choose **Compare revisions**. You see which words changed, and how many cases
passed, failed or could not be checked in each revision. **Compare case by
case** opens the two experiments side by side.

The results are paired only if both runs used the same dataset revision, model,
settings and variables.

## Limits

| Item | Limit |
| --- | --- |
| Cost limit of one run | More than 0 and at most 5 USD |
| Answer | 1,024 tokens, 30 seconds |
| Filled prompt | 16 KB, and 4 KB for one variable |
| At the same time | 3 calls, and 5 runs that wait or work |
| Kept | The latest 100 prompt runs. The page lists 50 |

A case is not sent if its input lacks the chosen field or looks like it holds a
password or key. The page lists these cases before you start.
