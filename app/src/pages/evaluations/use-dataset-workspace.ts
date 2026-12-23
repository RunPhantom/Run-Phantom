import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { evaluationsApi, type DatasetRevision } from "../../api/evaluations";
import type { BeforeDatasetChange } from "../../components/evaluations/use-dataset-draft-guard";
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
  const [openDraft, setOpenDraft] = useState<DatasetRevision | null>(null);
  const explicit = ids.length > 0 || versions.length > 0;
  const linkedDataset = ids[0] ?? "", linkedVersion = versions[0] ?? "";
  // The dataset picker follows new saves on reload. Numeric links always pin an immutable revision.
  const followLatest = linkedVersion === "latest";
  const valid = ids.length === 1 && versions.length === 1 && isDatasetId(linkedDataset)
    && (followLatest || /^[1-9]\d*$/.test(linkedVersion) && Number.isSafeInteger(Number(linkedVersion)));
  const selectedVersion = valid && !followLatest ? Number(linkedVersion) : undefined;
  const chosen = explicit ? valid ? linkedDataset : "" : openDraft?.datasetId;
  // Unsaved edits keep the revision they started from. A background refetch can bring a newer one, a new default dataset or an error.
  const draft = openDraft && openDraft.datasetId === chosen && openDraft.version === (selectedVersion ?? openDraft.version) ? openDraft : null;
  const datasetId = chosen ?? datasets.data?.[0]?.id ?? "";
  const dataset = datasets.data?.find(item => item.id === datasetId);
  const revision = useQuery({
    queryKey: ["evaluations", "revision", datasetId, selectedVersion],
    queryFn: () => evaluationsApi.revision(datasetId, selectedVersion),
    enabled: !!dataset, refetchOnMount: explicit ? "always" : true,
  });
  const missing = valid && !datasets.isFetching && !datasets.error && !dataset;
  const selectionError = explicit && !valid ? "Invalid dataset revision link. Choose a dataset and revision to continue."
    : (explicit || draft) && !datasets.isFetching && !datasets.error && !dataset ? "Selected dataset is unavailable or was deleted. Choose another dataset to continue."
      : explicit && !draft && revision.isError ? "Selected dataset revision is unavailable. Choose an existing revision to continue." : "";
  const visibleRevision = draft ?? (dataset && !selectionError && !datasets.isError && !revision.isError ? revision.data : undefined);
  // Another client can save between the two reads. The dataset list may then trail the revision that was just loaded.
  const latestVersion = Math.max(dataset?.latestVersion ?? 1, revision.data?.version ?? 1);
  const listIsBehind = !!dataset && dataset.latestVersion < latestVersion;
  useEffect(() => {
    if (listIsBehind) void queryClient.invalidateQueries({ queryKey: ["evaluations", "datasets"] });
  }, [listIsBehind, latestVersion, queryClient]);
  const historical = !!visibleRevision && visibleRevision.version < latestVersion;
  const guardRef = useRef<BeforeDatasetChange>(null);
  // Selections are links, so the editor's router guard covers them. Actions that replace the editor in place ask here.
  const beforeChange = useCallback((action: () => void) => {
    if (guardRef.current) guardRef.current(action);
    else action();
  }, []);
  /** Unsaved edits stay on "latest" after a newer save elsewhere, so a move to the latest names the revision to leave them. */
  const versionFor = (id: string, version?: number): number | "latest" =>
    version ?? (historical && id === draft?.datasetId ? latestVersion : "latest");
  return {
    datasets, revision, dataset, datasetId, visibleRevision, latestVersion, historical, draft, selectedVersion, selectionError, missing,
    guardRef, beforeChange, versionFor, setOpenDraft,
    error: selectionError || (datasets.error ?? revision.error)?.message,
  };
}
export type DatasetWorkspace = ReturnType<typeof useDatasetWorkspace>;
