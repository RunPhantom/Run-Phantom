import { randomUUID } from "node:crypto";
import { lstat, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { baselineFileProblem, formatBaselineFile, readBaselineFile, type BaselineFile } from "./baseline-file";
import { decodeCaseFile } from "./case-import";
import { EVALUATION_LIMITS as L, type DatasetFileV2 } from "./protocol";
import { EvaluationError } from "./validation-primitives";

/** Always beside the dataset file, so nobody has to say which baseline belongs to it. */
export const baselinePath = (datasetPath: string): string => `${datasetPath.replace(/\.json$/i, "")}.baseline.json`;
const refuse = (message: string): never => { throw new EvaluationError(message, 409); };

/** The bytes as they are, or null when there is no file. */
export async function baselineBytes(path: string): Promise<Buffer | null> {
  const found = await stat(path).catch((cause: NodeJS.ErrnoException) => cause.code === "ENOENT" ? null : refuse(`Cannot read ${path}.`));
  if (!found) return null;
  if (!found.isFile() || found.size > L.MAX_REQUEST) refuse(`${path} is not a baseline file.`);
  return readFile(path).catch(() => refuse(`Cannot read ${path}.`));
}
export const decodeBaseline = (bytes: Uint8Array): BaselineFile => readBaselineFile(decodeCaseFile(bytes));

/** The baseline for this dataset file, or a refusal. Read before anything is sent, because a run without it could not decide. */
export async function requireBaseline(datasetPath: string, dataset: DatasetFileV2): Promise<BaselineFile> {
  const path = baselinePath(datasetPath), bytes = await baselineBytes(path) ?? refuse(`There is no baseline file at ${path}. On the machine with the approved baseline, run runphantom eval baseline with this dataset file and --apply.`);
  const file = decodeBaseline(bytes), problem = baselineFileProblem(file, dataset);
  return problem ? refuse(problem) : file;
}

/** Replaces only the file that was compared. `before` holds its bytes, or null when there was none. */
export async function writeBaseline(path: string, file: BaselineFile, before: Buffer | null): Promise<void> {
  const text = formatBaselineFile(file), changed = () => refuse(`${path} changed while this command ran. Nothing was written. Run it again.`);
  const failed = (cause: NodeJS.ErrnoException) => refuse(`Could not write ${path} (${cause.code ?? "unknown error"}).`);
  if (await lstat(path).then(found => found.isSymbolicLink(), () => false)) refuse(`${path} is a link. Nothing was written. Replace the link with a file first.`);
  if (!before) { await writeFile(path, text, { flag: "wx" }).catch((cause: NodeJS.ErrnoException) => cause.code === "EEXIST" ? changed() : failed(cause)); return; }
  // A stop in the middle leaves the old file whole.
  const draft = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(draft, text, { flag: "wx" });
    if (!(await baselineBytes(path))?.equals(before)) changed();
    await rename(draft, path);
  } catch (cause) { if (cause instanceof EvaluationError) throw cause; failed(cause as NodeJS.ErrnoException); }
  finally { await rm(draft, { force: true }); }
}
