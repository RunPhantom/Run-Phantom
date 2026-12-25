export const EVALUATIONS_PATH = "/evaluations";
export const DATASETS_PATH = `${EVALUATIONS_PATH}/datasets`;
export const EXPERIMENTS_PATH = `${EVALUATIONS_PATH}/experiments`;
export const JUDGE_TRIALS_PATH = `${EVALUATIONS_PATH}/judge-trials`;
export const COMPARE_PATH = `${EVALUATIONS_PATH}/compare`;
export const NEW_CASE_PATH = `${EVALUATIONS_PATH}/cases/new`;
export const CONVERSATIONS_PATH = `${EVALUATIONS_PATH}/conversations`;
export const LIVE_PATH = `${EVALUATIONS_PATH}/live`;
export const REPORTS_PATH = `${EVALUATIONS_PATH}/reports`;
export const FINDINGS_PATH = `${REPORTS_PATH}/findings`;

/** Path segments that name a page, so they can never be read as an ID. */
const RESERVED = new Set([".", "..", "import", "repeats"]);

export function isDatasetId(value: string): boolean {
  return value.length > 0 && value.length <= 128 && !value.includes(String.fromCharCode(0)) && !RESERVED.has(value);
}
export function isExperimentId(value: string): boolean {
  return /^[\w-]{1,128}$/.test(value) && !RESERVED.has(value);
}

export function withQuery(path: string, params: URLSearchParams | Record<string, string>): string {
  const query = new URLSearchParams(params).toString();
  return query ? `${path}?${query}` : path;
}
export function datasetPath(id: string, version?: number | "latest"): string {
  return withQuery(`${DATASETS_PATH}/${encodeURIComponent(id)}`, version ? { version: String(version) } : {});
}
/** Navigation state that opens Run and compare on the dataset page. It is not in the address, so a copied link never opens it. */
export const RUN_AND_COMPARE = { runAndCompare: true } as const;
export function casePath(datasetId: string, caseId: string, version: number | "latest"): string {
  return withQuery(`${DATASETS_PATH}/${encodeURIComponent(datasetId)}/cases/${encodeURIComponent(caseId)}`, { version: String(version) });
}
export function experimentPath(id: string, caseId?: string): string {
  return withQuery(`${EXPERIMENTS_PATH}/${encodeURIComponent(id)}`, caseId ? { case: caseId } : {});
}

/**
 * The page that now holds what an old `/evaluations?…` link showed, or null when Overview should answer it.
 * The first match wins. `view` and `section` are dropped and every other parameter is carried over, renamed where the
 * new page uses another name. A link that names two experiments, datasets or revisions is never narrowed to one of them.
 */
export function legacyEvaluationPath(search: string): string | null {
  const params = new URLSearchParams(search);
  const view = params.get("view"), section = params.get("section");
  params.delete("view");
  params.delete("section");
  if (view === "evidence") return withQuery(REPORTS_PATH, params);
  if (view === "findings") return withQuery(FINDINGS_PATH, params);
  if (view === "scenarios") return withQuery(CONVERSATIONS_PATH, params);
  if (["experimentId", "datasetId", "version"].some(name => params.getAll(name).length > 1)) return null;

  const experimentId = params.get("experimentId"), datasetId = params.get("datasetId");
  function move(path: string, names: Record<string, string>, added: Record<string, string> = {}): string {
    const next = new URLSearchParams(added);
    for (const [name, value] of params) next.append(names[name] ?? name, value);
    return withQuery(path, next);
  }
  if (params.has("runId")) return withQuery(NEW_CASE_PATH, params);
  if (section === "compare") {
    return experimentId === null ? move(COMPARE_PATH, { datasetId: "dataset" })
      : move(COMPARE_PATH, { experimentId: "candidate", caseId: "case", datasetId: "dataset" }, params.has("baseline") ? {} : { baseline: "approved" });
  }
  if (experimentId !== null) {
    if (!isExperimentId(experimentId)) return null;
    params.delete("experimentId");
    return move(experimentPath(experimentId), { caseId: "case" });
  }
  if (section === "analysis" || section === "experiments") return move(EXPERIMENTS_PATH, { datasetId: "dataset" });
  if (datasetId !== null) {
    if (!isDatasetId(datasetId) || !params.has("version")) return null;
    params.delete("datasetId");
    return move(datasetPath(datasetId), {});
  }
  if (section === "dataset" && !params.has("version")) return move(DATASETS_PATH, {});
  return null;
}
