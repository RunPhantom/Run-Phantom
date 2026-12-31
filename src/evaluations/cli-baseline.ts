import { baselineFileProblem, readBaselineFile, type BaselineFile } from "./baseline-file";
import { baselineBytes, baselinePath, decodeBaseline, writeBaseline } from "./baseline-file-disk";
import { approvedHere, Daemon, EVALUATIONS, parseFlags, plural, readFileCases, say, Stop, stop, type Flags, type Kind } from "./cli";
import type { SavedBaselineFile } from "./experiments-protocol";
import type { SyncResult } from "./protocol";
import { EvaluationError } from "./validation-primitives";
import { localDate } from "../local-date";

const KINDS: Record<string, Kind> = { "--url": "text", "--apply": "switch", "--approved-by": "text" };
const describe = ({ approvedAt, approvedBy, cases }: BaselineFile) => {
  const failed = cases.filter(item => item.verdict === "fail").length;
  return `approved ${localDate(approvedAt)}${approvedBy ? ` by ${approvedBy}` : ""}, ${plural(cases.length, "case")}, ${failed ? `${failed} accepted as failing` : "all passed"}`;
};
/** The verdicts that a reviewer has to look at. Time and cost change with every approval, so they are not listed. */
function sayChanges(from: BaselineFile, to: BaselineFile): void {
  const before = new Map(from.cases.map(item => [item.key, item.verdict])), after = new Set(to.cases.map(item => item.key));
  for (const { key } of from.cases) if (!after.has(key)) say(`  removed  ${key}`);
  for (const { key, verdict } of to.cases) {
    const old = before.get(key);
    if (old !== verdict) say(old ? `  changed  ${key}, from ${old} to ${verdict}` : `  added    ${key}, ${verdict}`);
  }
}

async function save(flags: Flags, daemon: Daemon): Promise<number> {
  const path = baselinePath(flags.file), dataset = await readFileCases(flags.file), before = await baselineBytes(path);
  let old: BaselineFile | null = null;
  // It may hold a newer approval, or something else entirely, so only a person can give it up.
  try { old = before && decodeBaseline(before); } catch (cause) { if (cause instanceof EvaluationError) stop(`${path} was not replaced. ${cause.message}`); throw cause; }
  await daemon.connect();
  const { datasetId } = await daemon.read<SyncResult>(`${EVALUATIONS}/datasets/sync`, { dataset });
  if (!datasetId) return stop(`This machine has no dataset with the key ${dataset.key}, so it has no approved baseline for it. Run the file here and approve the result in the app first.`);
  const here = await approvedHere(daemon, datasetId), sameApproval = !!old && here?.approvedAt === Date.parse(old.approvedAt);
  // Saving the same approval again must not drop the name that the file already has.
  const approvedBy = flags.text.get("--approved-by") ?? (sameApproval ? old?.approvedBy : undefined);
  const { text } = await daemon.read<SavedBaselineFile>(`${EVALUATIONS}/datasets/${encodeURIComponent(datasetId)}/baselines/current/file${approvedBy ? `?${new URLSearchParams({ approvedBy })}` : ""}`);
  const next = readBaselineFile(text), problem = baselineFileProblem(next, dataset);
  if (problem) stop(`The baseline that is approved on this machine does not fit ${flags.file}. ${problem}`);
  if (old && Date.parse(old.approvedAt) > Date.parse(next.approvedAt)) stop(`${path} holds a newer approval (${old.approvedAt}) than this machine (${next.approvedAt}). Nothing was written. To replace it, approve the result in the app again.`);
  say(`This machine: ${describe(next)}.`);
  if (old?.digest === next.digest) { say(`${path} already holds this baseline.`); return 0; }
  if (old) { say(`${path}: ${describe(old)}.`); sayChanges(old, next); } else say(`${path} does not exist yet.`);
  if (!flags.on.has("--apply")) { say("Nothing was written. Add --apply to write the file."); return 0; }
  await writeBaseline(path, next, before);
  say(`Saved ${path}. Commit it beside ${flags.file}.`);
  return 0;
}

export async function cmdBaseline(args: string[], defaultUrl: string): Promise<number> {
  try {
    const flags = parseFlags(args, KINDS);
    return await save(flags, new Daemon(flags.text.get("--url") ?? defaultUrl));
  } catch (cause) {
    say(cause instanceof Stop || cause instanceof EvaluationError ? cause.message : "The command stopped after an internal error.");
    return 2;
  }
}
