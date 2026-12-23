# Investigate repeated failures

In **Evaluations → Experiments**, open **Repeated trials**, choose two to twenty finished experiments and select **Analyze selected trials**. The picker shows up to fifty recent experiments. The first selection sets the dataset revision. Each case needs a distinct capture in every selected experiment. Regrading one capture cannot demonstrate repeatability.

The matrix follows selection order. Choose a verdict, or a trial name in the case details, to open its experiment. Choose a case name to see which checks failed in each attempt, open the source run or send it to the review queue for inspection. Opening a link never adds an item to a queue. Frozen experiment evidence survives deletion of the source run.

## Interpret the counts

Each case belongs to one outcome group.

| Group | Evidence across the selection |
| --- | --- |
| Always passed | All outcomes passed. |
| Sometimes passed | At least one pass and one failure, with all outcomes resolved. |
| Never passed | All outcomes failed. |
| Unresolved | One or more outcomes were inconclusive, even when other attempts passed or failed. |

Two additional filters can overlap these groups. **Repeated failures** identifies cases where the same check failed at least twice. For example, two different JSON value checks failing once each do not count as one recurring problem. **Disagreements** counts cases where at least one comparable automatic verdict differs from the human rating.

The review summary counts individual case and experiment pairs. A false pass means the automatic verdict passed and the latest retained human rating failed. A false fail means the reverse. Inconclusive outcomes, cancelled experiments and experiments with execution errors remain in the matrix. Their reviews are excluded from agreement. Unreviewed outcomes contribute no rating. These comparisons apply to the whole case, which may have several checks.

Run the analysis again to pick up new reviews. Clearing the workspace, from any tab, removes the analysis and its selection. No experiment, evaluator, tool or provider is run again. Reviews leave the machine verdict and the all-trial gate unchanged. The displayed pass fraction describes the selected captures. It makes no assumption that the trials were independent.

## Read the export

**Download trial analysis JSON** saves the complete selected analysis, including cases hidden by filters. The same read-only report is available through `POST /api/evaluations/analyses/repeated-trials` or MCP `eval_run` with `action: "analyze"`. Supply `experimentIds` in the desired order.

The existing `runphantom-repeated-trial-analysis/v1` response includes `patterns` and `reviews` totals. Each case has a `pattern` and a `checks` array in frozen rule order. A check's `failedTrials` contains zero-based positions in the ordered `trials` array. Each outcome's `review` is `agree`, `falsePass`, `falseFail`, `excluded` or `null` for no retained rating. The report omits review notes, inputs, outputs, rule parameters and judge explanations. It includes experiment names, case names and run IDs, so inspect these before sharing.
