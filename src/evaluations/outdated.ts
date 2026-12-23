import type { DatasetCase, Experiment } from "./protocol";
import * as store from "./store";
import { EvaluationError } from "./validation";

/** What a result depends on. The name and the place of a case change no answer. */
const definitions = (cases: readonly DatasetCase[]) => JSON.stringify(cases.map(({ id, input, rules, tags, expectedAnswer }) => [id, input, rules, tags, expectedAnswer ?? null]).sort(([a], [b]) => String(a) < String(b) ? -1 : 1));

/** Whether the dataset asks for something else now than when this experiment was graded. */
export function isOutdated({ datasetId, datasetVersion }: Pick<Experiment, "datasetId" | "datasetVersion">): boolean {
  try {
    const latest = store.getRevision(datasetId);
    return latest.version !== datasetVersion && definitions(latest.cases) !== definitions(store.getRevision(datasetId, datasetVersion).cases);
  } catch (cause) {
    // The frozen result of a dataset that was deleted has nothing newer to be measured by.
    if (cause instanceof EvaluationError && cause.status === 404) return false;
    throw cause;
  }
}
