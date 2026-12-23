/** The pages that show what Run and compare produced. */
export const resultPath = (experimentId: string, caseId: string | null = null) => `/evaluations/experiments/${encodeURIComponent(experimentId)}${caseId ? `?${new URLSearchParams({ case: caseId })}` : ""}`;
export const comparePath = (baseline: string, candidate: string, caseId: string | null = null) => `/evaluations/compare?${new URLSearchParams({ baseline, candidate, ...(caseId ? { case: caseId } : {}) })}`;
