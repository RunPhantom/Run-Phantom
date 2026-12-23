import type { CaseReaders } from "./dataset-file";
import { sanitizeSnapshotText } from "./snapshot-text";
import { parseRule } from "./validation";

/** The same rules for the daemon, the command and the page, so a file that one of them accepts is never refused by another. */
export const caseReaders: CaseReaders = { parseRule, keepsText: text => sanitizeSnapshotText(text).value === text };
