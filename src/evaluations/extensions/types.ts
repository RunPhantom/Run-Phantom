import type { Database } from "bun:sqlite";
import type { Router } from "express";
import type { ExecutionRuntime } from "../execution-runtime";
import type { GenerationAuthority, GuardedRoutes } from "../guarded-router";
import type { ComparisonReceipt } from "../../prompts/comparison-types";
import type { PromptRunHost } from "../prompt-runs";
import type { EvaluationService } from "../service";
import type { SpendLedger } from "../spend";
import type { WaitForTraces } from "../trace-wait";

export interface ExtensionContext {
  database: Database; evaluations: EvaluationService; authority: GenerationAuthority; executions: ExecutionRuntime; spend: SpendLedger; waitForTraces: WaitForTraces;
  prompts: PromptRunHost & { comparison(id: string): ComparisonReceipt };
  /** Tells every open page. Use it for "spans" when a run was added or changed. */
  broadcast: (event: string, data: unknown) => void;
}
/** `path` is below /api/evaluations. The guard needs the path and the body limit, so a lane cannot mount a router without them. */
export type MountGuarded = (path: `/${string}`, bodyLimit: number, register: (routes: GuardedRoutes) => void) => void;
export interface EvaluationExtension {
  /** Ordinary evaluation routes. */
  mount?(router: Router): void;
  /** Routes that can reach the user's agent, behind the same guard as dataset execution. They are matched before `/executions/:id`. */
  mountGuarded?(mount: MountGuarded): void;
  /** Called after ingest commits. Must return at once and never throw. */
  runsUpdated?(runIds: readonly string[]): void;
  /** Called just before runs are deleted. A lane that throws keeps them. */
  runsDeleting?(runIds: readonly string[]): void;
  /** Stop admission, abort work and resolve once nothing can write. */
  beginClear?(): Promise<void>;
  finishClear?(): void;
  close?(): Promise<void>;
}
export type CreateExtension = (context: ExtensionContext) => EvaluationExtension;
