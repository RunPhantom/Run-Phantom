/**
 * Compares two recorded versions of the agent's code. Holds names and fingerprints only: `parseCodeVersion` refuses any other field,
 * so file contents cannot be saved by mistake.
 *
 * The recorder lists every file of the repository that Git tracks or would add, not only the uncommitted ones. Otherwise two runs
 * on different commits could not be compared without asking Git again, and committing an edit would look like a change.
 */
import { array, boundedText, EvaluationError, fields, object } from "./validation-primitives";

export const CODE_VERSION_LIMITS = { MAX_FILES: 10_000, MAX_PATH: 512 } as const;
export const NOT_RECORDED = "Code version not recorded";

export type FileKind = "prompt" | "tool" | "other";
export interface CodeFile {
  path: string;
  /** A hash of the contents in lowercase hex, 40 or 64 characters. Both versions must use the same kind of hash. */
  fingerprint: string;
  /** Left out when the recorder does not know. The name decides then. */
  kind?: FileKind;
}
export interface CodeVersion {
  commit: string;
  /** True when the folder held uncommitted changes. Their fingerprints are in `files`. */
  dirty: boolean;
  /** False when any file was left out, for example over a limit or with an unsafe name. */
  complete: boolean;
  files: CodeFile[];
}
export interface ChangedFile { path: string; change: "changed" | "added" | "removed"; kind: FileKind }
export interface CodeChange {
  status: "changed" | "same" | "unclear" | "notRecorded";
  /** Prompts first, then tool definitions, then the rest, each by path. */
  files: ChangedFile[];
  /** Files recorded on one side only, or with fingerprints that cannot be compared. */
  unclear: string[];
  /** False when the list may lack a change. */
  complete: boolean;
  sentence: string;
}

const PATH_PART = /^(?!\.{1,2}$)[^\p{C}\p{Zl}\p{Zp}\\:]+$/u;
export const isSafePath = (path: string) => path.length <= CODE_VERSION_LIMITS.MAX_PATH && path.trim() !== "" && path.split("/").every(part => PATH_PART.test(part));
const KINDS: readonly unknown[] = ["prompt", "tool", "other"] satisfies FileKind[];
function error(message: string): never { throw new EvaluationError(message); }

export function parseCodeVersion(value: unknown): CodeVersion {
  const version = object(value, "Code version");
  fields(version, ["commit", "dirty", "complete", "files"], "Code version");
  const { commit, dirty, complete } = version;
  if (typeof commit !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) return error("Code version needs a full commit ID");
  if (typeof dirty !== "boolean" || typeof complete !== "boolean") return error("Code version needs true or false for dirty and complete");
  const seen = new Set<string>();
  const files = array(version.files, "Code version files", CODE_VERSION_LIMITS.MAX_FILES).map((raw): CodeFile => {
    const file = object(raw, "Code file");
    fields(file, ["path", "fingerprint", "kind"], "Code file");
    const path = boundedText(file.path, "Code file path", CODE_VERSION_LIMITS.MAX_PATH);
    if (!isSafePath(path)) error("Code file path must be a plain path inside the project folder");
    if (seen.has(path)) error("Code version lists a file twice");
    seen.add(path);
    if (typeof file.fingerprint !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(file.fingerprint)) return error("Code file fingerprint must be a hash");
    if (file.kind !== undefined && !KINDS.includes(file.kind)) error("Code file kind must be prompt, tool or other");
    return { path, fingerprint: file.fingerprint, ...(file.kind === undefined ? {} : { kind: file.kind as FileKind }) };
  });
  return { commit, dirty, complete, files };
}

const word = (words: string) => new RegExp(`(?:^|[/._-])(?:${words})(?:[/._-]|$)`, "i");
const TEST_FILE = word("tests?|specs?|__tests__"), PROMPT_FILE = word("prompts?|instructions?|agents\\.md|claude\\.md|skill\\.md"), TOOL_FILE = word("tools?|toolkits?|mcp");
/** Only decides what is listed first. A wrong guess never hides a file. */
function kindOf({ path, kind }: CodeFile): FileKind {
  if (kind) return kind;
  const words = path.replace(/([a-z\d])([A-Z])/g, "$1-$2");
  return TEST_FILE.test(words) ? "other" : PROMPT_FILE.test(words) ? "prompt" : TOOL_FILE.test(words) ? "tool" : "other";
}
const byText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function compareCode(baseline: CodeVersion | null | undefined, candidate: CodeVersion | null | undefined): CodeChange {
  if (!baseline || !candidate) {
    const side = baseline ? " for the candidate" : candidate ? " for the baseline" : "";
    return { status: "notRecorded", files: [], unclear: [], complete: false, sentence: NOT_RECORDED + side };
  }
  const before = new Map(baseline.files.map(file => [file.path, file])), after = new Map(candidate.files.map(file => [file.path, file]));
  const files: ChangedFile[] = [];
  const unclear: string[] = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(path), now = after.get(path);
    if (old && now) {
      if (old.fingerprint === now.fingerprint) continue;
      if (old.fingerprint.length !== now.fingerprint.length) unclear.push(path);
      else files.push({ path, change: "changed", kind: kindOf(now) });
    } else if (now) {
      if (baseline.complete) files.push({ path, change: "added", kind: kindOf(now) }); else unclear.push(path);
    } else if (old) {
      if (candidate.complete) files.push({ path, change: "removed", kind: kindOf(old) }); else unclear.push(path);
    }
  }
  // Two clean records of one commit are no exception: a file that the recorder left out may have been edited, and nothing says so.
  const complete = baseline.complete && candidate.complete && !unclear.length;
  const order: readonly FileKind[] = ["prompt", "tool", "other"];
  files.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || byText(a.path, b.path));
  unclear.sort(byText);
  const count = `${files.length} ${files.length === 1 ? "file" : "files"} changed since the baseline.`;
  if (files.length) return { status: "changed", files, unclear, complete, sentence: complete ? `Candidate: ${count}` : `Candidate: at least ${count} Some files were not recorded.` };
  return complete ? { status: "same", files, unclear, complete, sentence: "No files changed since the baseline." }
    : { status: "unclear", files, unclear, complete, sentence: "Some files were not recorded, so we cannot tell what changed since the baseline." };
}
