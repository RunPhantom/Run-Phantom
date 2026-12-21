/** A proposed experiment selection. Always recheck it against the selected revision and current captures. */
export type ExperimentCandidates = {
  datasetId: string;
  version: number;
  datasetHash: string;
  assignments: Array<{ caseId: string; runId: string }>;
};
