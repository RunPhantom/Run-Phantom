import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { evaluationsApi } from "../../api/evaluations";
import { isDatasetId } from "./legacy-path";
import { useDatasets } from "./data";

/** Every value a link gives, so a link that names two datasets or revisions is refused instead of narrowed to one. */
export interface DatasetLink { ids: string[]; versions: string[] }

/** The dataset query of a page whose path does not name one. A dataset without a revision follows its latest. */
export function datasetLink(params: URLSearchParams, name = "datasetId"): DatasetLink {
  const ids = params.getAll(name), versions = params.getAll("version");
  return { ids, versions: ids.length && !versions.length ? ["latest"] : versions };
}

export function useDatasetWorkspace({ ids, versions }: DatasetLink) {
  const queryClient = useQueryClient();
  const datasets = useDatasets();
  const explicit = ids.length > 0 || versions.length > 0;
  const linkedDataset = ids[0] ?? "", linkedVersion = versions[0] ?? "";
  // The dataset picker follows new saves on reload. Numeric links always pin an immutable revision.
  const followLatest = linkedVersion === "latest";
  const valid = ids.length === 1 && versions.length === 1 && isDatasetId(linkedDataset)
    && (followLatest || /^[1-9]\d*$/.test(linkedVersion) && Number.isSafeInteger(Number(linkedVersion)));
  const selectedVersion = valid && !followLatest ? Number(linkedVersion) : undefined;
  const datasetId = explicit ? valid ? linkedDataset : "" : datasets.data?.[0]?.id ?? "";
  const dataset = datasets.data?.find(item => item.id === datasetId);
  const revision = useQuery({
    queryKey: ["evaluations", "revision", datasetId, selectedVersion],
    queryFn: () => evaluationsApi.revision(datasetId, selectedVersion),
    enabled: !!dataset, refetchOnMount: explicit ? "always" : true,
  });
  const missing = valid && !datasets.isFetching && !datasets.error && !dataset;
  const selectionError = explicit && !valid ? "Invalid dataset revision link. Choose a dataset and revision to continue."
    : explicit && !datasets.isFetching && !datasets.error && !dataset ? "Selected dataset is unavailable or was deleted. Choose another dataset to continue."
      : explicit && revision.isError ? "Selected dataset revision is unavailable. Choose an existing revision to continue." : "";
  const visibleRevision = dataset && !selectionError && !datasets.isError && !revision.isError ? revision.data : undefined;
  // Another client can save between the two reads. The dataset list may then trail the revision that was just loaded.
  const latestVersion = Math.max(dataset?.latestVersion ?? 1, revision.data?.version ?? 1);
  const listIsBehind = !!dataset && dataset.latestVersion < latestVersion;
  useEffect(() => {
    if (listIsBehind) void queryClient.invalidateQueries({ queryKey: ["evaluations", "datasets"] });
  }, [listIsBehind, latestVersion, queryClient]);
  const historical = !!visibleRevision && visibleRevision.version < latestVersion;
  return {
    datasets, revision, dataset, datasetId, visibleRevision, latestVersion, historical, selectedVersion, selectionError, missing,
    refetch: () => queryClient.invalidateQueries({ queryKey: ["evaluations"] }),
    error: selectionError || (datasets.error ?? revision.error)?.message,
  };
}
export type DatasetWorkspace = ReturnType<typeof useDatasetWorkspace>;
