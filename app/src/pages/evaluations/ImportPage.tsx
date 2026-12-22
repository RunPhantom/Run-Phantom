import { useId } from "react";
import { Link } from "react-router-dom";
import { DuplicateJsonKeyError, LossyJsonNumberError, parseUniqueJsonEvidence } from "../../../../src/evaluations/json-evidence";
import { evaluationsApi } from "../../api/evaluations";
import { useImportDraft } from "../../components/evaluations/drafts";
import { DisabledReason, Field } from "../../components/evaluations/field";
import { textareaClass } from "../../components/evaluations/RuleEditor";
import { Button } from "../../components/ui/button";
import { PageHeader } from "../../components/ui/typography";
import { useOpenDataset, useOperation, useSavedRevision } from "./dataset-parts";
import { DATASETS_PATH } from "./legacy-path";

const MAX_IMPORT_BYTES = 2 * 1024 * 1024;

export function ImportPage() {
  const [json, setJson] = useImportDraft();
  const { busy, error, perform } = useOperation();
  const saved = useSavedRevision(useOpenDataset());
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
  return <div className="evaluation-workspace">
    <PageHeader title="Import a dataset" className="evaluation-header"
      eyebrow={<Link to={DATASETS_PATH}>Datasets</Link>}
      description="Use a JSON file exported from Run Phantom. It brings case names, inputs, tags and rules; links to runs in the other workspace are left out." />
    <section aria-label="Dataset file" className="evaluation-panel evaluation-import space-y-4">
      <Field label="Import dataset file"><input type="file" accept=".json,application/json" className="text-xs" disabled={busy} onChange={event => {
        const file = event.target.files?.[0];
        if (file) void perform(async () => {
          if (file.size > MAX_IMPORT_BYTES) throw new Error("Dataset import exceeds 2 MiB.");
          setJson(await file.text());
        });
        event.target.value = "";
      }} /></Field>
      <Field label="Dataset JSON"><textarea className={`${textareaClass} min-h-36`} maxLength={MAX_IMPORT_BYTES} value={json} onChange={event => setJson(event.target.value)} /></Field>
      <div className="space-y-2">
        <Button disabled={busy || !!blocker} aria-describedby={blocker ? reasonId : undefined} onClick={() => void perform(importJson)}>Import JSON</Button>
        <DisabledReason id={reasonId} reason={!busy && blocker} />
      </div>
      {error && <p role="alert" className="text-13 text-rp-danger">{error}</p>}
    </section>
  </div>;
}
