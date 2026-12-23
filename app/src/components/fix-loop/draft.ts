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
  /** The exact question about the model judge that was agreed to. Another provider or more calls is another question. */
  agreedTo?: string;
}
export const EMPTY_DRAFT: SetupDraft = { runs: FIX_CHECK_LIMITS.DEFAULT_RUNS };
