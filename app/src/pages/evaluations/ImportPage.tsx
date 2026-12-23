import { useId, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { decodeCaseFile, readCaseFile, type ImportTable } from "../../../../src/evaluations/case-import";
import { DuplicateJsonKeyError, LossyJsonNumberError, parseUniqueJsonEvidence } from "../../../../src/evaluations/json-evidence";
import { evaluationsApi, type DatasetRevision } from "../../api/evaluations";
import { useImportDraft } from "../../components/evaluations/drafts";
import { DisabledReason, Field } from "../../components/evaluations/field";
import { ImportCases } from "../../components/evaluations/ImportCases";
import { LeaveGuard } from "../../components/evaluations/leave-guard";
import { useKeepWork } from "../../components/evaluations/unsaved-work";
import { textareaClass } from "../../components/evaluations/RuleEditor";
import { Button } from "../../components/ui/button";
import { PageHeader } from "../../components/ui/typography";
import { useOpenDataset, useOperation, useSavedRevision } from "./dataset-parts";
import { plural } from "../../utils/helpers";
import { DATASETS_PATH } from "./legacy-path";

const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
type CaseFile = { name: string; table: ImportTable };

export function ImportPage() { return <LeaveGuard title="Discard this import?"><ImportFile /></LeaveGuard>; }

function ImportFile() {
  const [params] = useSearchParams(), [target, setTarget] = useState(params.get("datasetId") ?? ""), [json, setJson] = useImportDraft();
  const [cases, setCases] = useState<CaseFile | null>(null);
  const { busy, error, perform } = useOperation();
  const open = useOpenDataset(), keepWork = useKeepWork();
  const saved = useSavedRevision(revision => { let path = ""; keepWork(() => { path = open(revision); }); return path; });
  const reasonId = useId();
  const blocker = !json.trim() ? "Choose a file or paste the dataset JSON." : null;
  async function importJson() {
    if (new TextEncoder().encode(json).byteLength > MAX_IMPORT_BYTES) throw new Error("Dataset import exceeds 2 MiB.");
    let parsed: unknown;
    try { parsed = parseUniqueJsonEvidence(json); } catch (cause) {
      if (cause instanceof LossyJsonNumberError || cause instanceof DuplicateJsonKeyError) throw cause;
      throw new Error("Dataset import is not valid JSON.");
    }
    const imported = await evaluationsApi.importDataset(parsed);
    setJson(current => current === json ? "" : current);
    saved(imported, "Portable dataset imported. Local source identities were not imported.");
  }
  async function choose(file: File) {
    if (file.size > MAX_IMPORT_BYTES) throw new Error("Dataset import exceeds 2 MiB.");
    const format = /\.csv$/i.test(file.name) ? "csv" as const : /\.(?:jsonl|ndjson)$/i.test(file.name) ? "jsonl" as const : null;
    if (!format) { setCases(null); setJson(await file.text()); return; }
    setCases({ name: file.name, table: readCaseFile(decodeCaseFile(new Uint8Array(await file.arrayBuffer())), format) });
  }
  function imported(revisions: DatasetRevision[], added?: { count: number; already: number }) {
    if (added) return saved(revisions[0], `Added ${plural(added.count, "case")} to ${revisions[0].datasetName}, revision ${revisions[0].version}.${added.already ? ` ${plural(added.already, "case")} left out.` : ""}`);
    const count = revisions.reduce((sum, item) => sum + item.cases.length, 0);
    saved(revisions[0], revisions.length === 1 ? `Imported ${count} ${count === 1 ? "case" : "cases"}.` : `Imported ${count} cases as ${revisions.length} datasets. This is the first one.`);
  }
  return <div className="evaluation-workspace">
    <PageHeader title={target ? "Import cases" : "Import a dataset"} className="evaluation-header"
      eyebrow={<Link to={DATASETS_PATH}>Datasets</Link>}
      description="Use a CSV or JSONL file with one case per line, or a JSON file exported from Run Phantom. Nothing is saved until you confirm." />
    {cases ? <ImportCases fileName={cases.name} table={cases.table} target={target} onTarget={setTarget} onCancel={() => setCases(null)} onImported={imported} />
      : <section aria-label="Dataset file" className="evaluation-panel evaluation-import space-y-4">
        <Field label="Import dataset file"><input type="file" accept=".csv,.jsonl,.ndjson,.json,text/csv,application/json" className="text-xs" disabled={busy} onChange={event => {
          const file = event.target.files?.[0];
          if (file) void perform(() => choose(file));
          event.target.value = "";
        }} /></Field>
        <p className="evaluation-meta">CSV, JSONL or JSON, up to 2 MiB.{target && " A CSV or JSONL file can be added to a dataset you already have. A JSON file always makes a new one."}</p>
        <Field label="Dataset JSON"><textarea className={`${textareaClass} min-h-36`} maxLength={MAX_IMPORT_BYTES} value={json} onChange={event => setJson(event.target.value)} /></Field>
        <div className="space-y-2">
          <Button disabled={busy || !!blocker} aria-describedby={blocker ? reasonId : undefined} onClick={() => void perform(importJson)}>Import JSON</Button>
          <DisabledReason id={reasonId} reason={!busy && blocker} />
        </div>
        {error && <p role="alert" className="text-13 text-rp-danger">{error}</p>}
      </section>}
  </div>;
}
