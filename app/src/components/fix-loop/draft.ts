import type { Rule } from "../../../../src/evaluations/protocol";
import { FIX_CHECK_LIMITS } from "../../../../src/evaluations/fix-loop-protocol";

export interface Written { id: string; rule: Rule }
let nextId = 0;
export const write = (rule: Rule): Written => ({ id: `check-${nextId++}`, rule });
/** What the person has entered but not started. It lives above the panel, so closing the panel to look at the run loses nothing. */
export interface SetupDraft {
  /** Undefined until the person picks something. The newest failed result is then preselected, also when it arrives later. */
  chosen?: string;
  /** Undefined until the checks that describe the failure were filled in. */
  written?: Written[]; runs: number;
  /** True once the person changed the list. Checks that were only filled in are no loss. */
  edited?: true;
  /** What the person wrote before the checks of an earlier result took its place. */
  aside?: Written[];
}
export const EMPTY_DRAFT: SetupDraft = { runs: FIX_CHECK_LIMITS.DEFAULT_RUNS };
