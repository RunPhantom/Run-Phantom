import type { GatePolicy } from "./protocol";
import { EvaluationError } from "./validation-primitives";
import { tagKey } from "./tag-results";

export const DEFAULT_GATE: Readonly<GatePolicy> = { minPassRate: 1, mustPassTags: [] };
export const MAX_MUST_PASS_TAGS = 20;
const MAX_TAG = 64;

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** The spread turns a gap in the list into `undefined`. `every` alone skips gaps, so a missing case would go unnoticed. */
export const isListOf = (value: unknown, readable: (item: unknown) => boolean): value is unknown[] => Array.isArray(value) && [...value as unknown[]].every(readable);
export const isTextList = (value: unknown): value is string[] => isListOf(value, item => typeof item === "string");

/** Takes `unknown`, because a policy also arrives from files and reports. `null` means it can be used. */
export function gatePolicyProblem(policy: unknown): string | null {
  if (!isRecord(policy)) return "A gate needs a pass rate and a list of must-pass tags.";
  const { minPassRate, mustPassTags } = policy;
  // A requirement this build does not know cannot be shown to be met.
  if (Object.keys(policy).some(key => key !== "minPassRate" && key !== "mustPassTags")) return "A gate accepts only a pass rate and must-pass tags.";
  // JSON turns NaN into null, and null compares like 0, which would accept any failure.
  if (typeof minPassRate !== "number" || !(minPassRate >= 0 && minPassRate <= 1)) return "The pass rate must be between 0 and 1.";
  if (!isTextList(mustPassTags)) return "Must-pass tags must be a list of texts.";
  if (mustPassTags.length > MAX_MUST_PASS_TAGS) return `A gate accepts at most ${MAX_MUST_PASS_TAGS} must-pass tags.`;
  if (mustPassTags.some(tag => !tagKey(tag) || tag.length > MAX_TAG)) return `A must-pass tag needs 1 to ${MAX_TAG} characters.`;
  if (new Set(mustPassTags.map(tagKey)).size !== mustPassTags.length) return "Each must-pass tag may appear once.";
  return null;
}

/** A pipeline may add to a reviewed gate but never weaken it. Without a saved gate, the flags are the gate. */
export function tightenGate(saved: GatePolicy | null, flags: Partial<GatePolicy>): GatePolicy {
  const base = saved ?? DEFAULT_GATE, refuse = (problem: string | null) => { if (problem !== null) throw new EvaluationError(problem); };
  refuse(gatePolicyProblem(base));
  // A misspelt flag would otherwise drop a requirement without a word.
  if (!isRecord(flags) || Object.keys(flags).some(key => key !== "minPassRate" && key !== "mustPassTags")) throw new EvaluationError("A gate accepts only a pass rate and must-pass tags.");
  const { minPassRate = base.minPassRate, mustPassTags: added = [] } = flags;
  if (!isTextList(added)) throw new EvaluationError("Must-pass tags must be a list of texts.");
  if (saved && minPassRate < saved.minPassRate) throw new EvaluationError(`A pass rate of ${minPassRate} is looser than the saved gate, which needs ${saved.minPassRate}`);
  const tags = new Map<string, string>();
  for (const tag of [...base.mustPassTags, ...added]) if (!tags.has(tagKey(tag))) tags.set(tagKey(tag), tag);
  const policy = { minPassRate, mustPassTags: [...tags.values()] };
  refuse(gatePolicyProblem(policy));
  return policy;
}
