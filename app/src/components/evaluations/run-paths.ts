/** The pages that show what Run and compare produced. */
export const resultPath = (experimentId: string) => `/evaluations/experiments/${encodeURIComponent(experimentId)}`;
export const comparePath = (baseline: string, candidate: string) => `/evaluations/compare?${new URLSearchParams({ baseline, candidate })}`;
