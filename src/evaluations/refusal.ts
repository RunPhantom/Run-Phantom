import type { RefusalCode } from "./experiments-protocol";
import { EvaluationError } from "./validation-primitives";

/** A 409 that a page can act on without reading the sentence. */
export class EvaluationRefusal extends EvaluationError {
  constructor(readonly code: RefusalCode, message: string, readonly cases: string[] = [], readonly calls?: number) { super(message, 409); this.name = "EvaluationRefusal"; }
}

/** Names at most three, because a refusal is one sentence. */
export function listNames(names: readonly string[]): string {
  const shown = names.slice(0, 3).map(name => name.length > 60 ? `${name.slice(0, 59)}…` : name).join(", ");
  return names.length > 3 ? `${shown} and ${names.length - 3} more` : shown;
}
