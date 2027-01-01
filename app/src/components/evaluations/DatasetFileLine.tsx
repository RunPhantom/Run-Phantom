import { useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { decodeCaseFile } from "../../../../src/evaluations/case-import";
import { caseReaders } from "../../../../src/evaluations/case-readers";
import { canonicalCase, formatDatasetFile, newStableKey, readDatasetFile, type FileCase } from "../../../../src/evaluations/dataset-file";
import type { DatasetFileV2, DatasetRevision, GatePolicy, SyncResult } from "../../../../src/evaluations/protocol";
import { evaluationsApi } from "../../api/evaluations";
import { executionApi } from "../../api/evaluations-d";
import { ApiError } from "../../api/request";
import { useMounted } from "../../hooks/use-mounted";
import { plural } from "../../utils/helpers";
import { Button } from "../ui/button";
import { OwnCommand } from "./OwnCommand";
import { useLocalService } from "../../shell/otlp";
import { projectCommand } from "../connect/connect-snippets";
import { saveFile } from "./save-file";

const FIELD_NAMES = { name: "name", input: "input", expectedAnswer: "expected answer", tags: "tags", rules: "checks" } as const;
const MAX_SAME_NAME = 100;
const gateText = (gate: GatePolicy | null | undefined) => gate ? `${Number((gate.minPassRate * 100).toFixed(4))}% must pass, must-pass tags: ${gate.mustPassTags.join(", ") || "none"}` : "none";
interface Compared { fileName: string; file: DatasetFileV2; result: SyncResult }

/** What is different in a case, by the same comparison that the sync makes. */
function changedFields(before: FileCase | undefined, after: FileCase | undefined): string {
  if (!before || !after) return "";
  const [a, b] = [canonicalCase(before), canonicalCase(after)];
  return (Object.keys(FIELD_NAMES) as Array<keyof typeof FIELD_NAMES>).filter(field => JSON.stringify(a[field]) !== JSON.stringify(b[field])).map(field => FIELD_NAMES[field]).join(", ");
}

/** Keeps a dataset and a file in the owner's repository the same. The page never reads or writes that repository itself. */
export function DatasetFileLine({ datasetId }: { datasetId: string }) {
  const queryClient = useQueryClient(), navigate = useNavigate(), mounted = useMounted(), inputId = useId();
  const [compared, setCompared] = useState<Compared | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const saved = useQuery({ queryKey: ["evaluations", "dataset-file", datasetId], queryFn: ({ signal }) => executionApi.exportFileIfPrepared(datasetId, signal), retry: false, staleTime: 0 });
  const unprepared = saved.data === null;
  async function perform(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError(""); setNotice("");
    try { await work(); } catch (cause) { setError(cause instanceof Error ? cause.message : "Could not finish this."); } finally { setBusy(false); }
  }
  async function openLatest(message: string) {
    setCompared(null); setNotice(message);
    await queryClient.invalidateQueries({ queryKey: ["evaluations"] });
    if (mounted()) void navigate(`/evaluations/datasets/${encodeURIComponent(datasetId)}?version=latest`, { preventScrollReset: true, state: { keepControlFocus: true } });
  }
  const prepare = () => perform(async () => {
    const revision = await evaluationsApi.revision(datasetId), used: string[] = [];
    let next: DatasetRevision | null = null;
    while (!next) {
      const key = newStableKey(revision.datasetName, used);
      try { next = await executionApi.adoptKeys(datasetId, { key, expectedVersion: revision.version }); }
      // Two datasets may share a name. Only the daemon knows which keys are taken.
      catch (cause) { if (!(cause instanceof ApiError && cause.status === 409 && /already uses this key/.test(cause.message)) || used.push(key) > MAX_SAME_NAME) throw cause; }
    }
    await openLatest(`Every case now has a stable key. Saved as revision ${next.version}.`);
  });
  const { data: service } = useLocalService();
  const download = () => perform(async () => {
    const file = await executionApi.exportFile(datasetId);
    saveFile(`${file.key}.json`, formatDatasetFile(file));
    setNotice(`Saved ${file.key}.json. Keep it beside your code and run it with: ${projectCommand(service ?? { port: null, runtime: "source" }, `eval run ${file.key}.json`, "--agent NAME --allow-side-effects")}`);
  });
  const compare = (chosen: File) => perform(async () => {
    setCompared(null);
    const file = readDatasetFile(decodeCaseFile(new Uint8Array(await chosen.arrayBuffer())), caseReaders);
    if (saved.data && file.key !== saved.data.key) throw new Error(`This file belongs to the dataset “${file.key}”, and this one is “${saved.data.key}”.`);
    setCompared({ fileName: chosen.name, file, result: await executionApi.sync({ dataset: file }) });
  });
  const apply = ({ file, result }: Compared) => perform(async () => {
    const written = await executionApi.sync({ dataset: file, apply: true, ...(result.fromVersion === null ? {} : { expectedVersion: result.fromVersion }) });
    await openLatest(written.toVersion === result.fromVersion ? "Saved the file. Its cases had not changed." : `Saved the file as revision ${written.toVersion}.`);
  });
  const changes = compared ? compared.result.added.length + compared.result.changed.length + compared.result.removed.length + Number(compared.result.gateChanged) + Number(!!compared.result.name) : 0;
  const nameOf = (key: string) => compared?.file.cases.find(item => item.key === key)?.name ?? saved.data?.cases.find(item => item.key === key)?.name ?? key;

  return <><section aria-label="Repository file" className="evaluation-file-line">
    <header>
      <div className="min-w-0"><h3>Repository file</h3>
        <p className="evaluation-meta">{saved.isLoading ? "Checking…" : unprepared ? "Keep these cases in a file beside your code. Each case first needs a stable key, which is added once."
          : saved.data ? "Download these cases, or compare them with the file in your repository." : saved.error?.message}</p></div>
      <div className="flex flex-wrap gap-2">
        {unprepared ? <Button size="sm" variant="outline" disabled={busy} onClick={() => void prepare()}>Prepare for a repository file</Button> : saved.data && <>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void download()}>Download file</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => document.getElementById(inputId)?.click()}>Compare with a file</Button>
          <input id={inputId} type="file" accept=".json,application/json" aria-label="Dataset file to compare" tabIndex={-1} className="evaluation-visually-hidden" onChange={event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void compare(file); }} />
        </>}
      </div>
    </header>
    {notice && <p role="status" className="[overflow-wrap:anywhere]">{notice}</p>}
    {error && <p role="alert" className="text-13 text-rp-danger">{error}</p>}
    {compared && (changes === 0 ? <p role="status">{compared.fileName} · in sync, {plural(compared.result.unchanged, "case")}.</p> : <div className="space-y-3">
      <p role="status" className="font-medium">{compared.fileName} · {plural(changes, "difference")}</p>
      <ul className="evaluation-file-changes" aria-label="Differences" tabIndex={0}>
        {compared.result.removed.map(key => <li key={`removed ${key}`}><span data-change="removed">Removed</span><span>{nameOf(key)}</span></li>)}
        {compared.result.changed.map(key => <li key={`changed ${key}`}><span>Changed</span><span>{nameOf(key)} <span className="evaluation-meta">{changedFields(saved.data?.cases.find(item => item.key === key), compared.file.cases.find(item => item.key === key))}</span></span></li>)}
        {compared.result.added.map(key => <li key={`added ${key}`}><span>Added</span><span>{nameOf(key)}</span></li>)}
        {compared.result.gateChanged && <li><span>Changed</span><span>Release gate <span className="evaluation-meta">from {gateText(compared.result.gate?.from)} to {gateText(compared.result.gate?.to)}</span></span></li>}
        {compared.result.name && <li><span>Changed</span><span>Dataset name <span className="evaluation-meta">from {compared.result.name.from} to {compared.result.name.to}</span></span></li>}
      </ul>
      {compared.result.removed.length > 0 && <p className="evaluation-caution">Applying this removes {plural(compared.result.removed.length, "case")} from the next revision. A removed case no longer guards against its failure.</p>}
      <div className="flex flex-wrap gap-2"><Button size="sm" disabled={busy} onClick={() => void apply(compared)}>Apply {plural(changes, "change")}</Button><Button size="sm" variant="ghost" disabled={busy} onClick={() => setCompared(null)}>Close</Button></div>
    </div>)}
  </section>
  {saved.data && <OwnCommand fileName={`${saved.data.key}.json`} />}
  </>;
}
