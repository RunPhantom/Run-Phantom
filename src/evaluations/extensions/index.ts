import type { Router } from "express";
import { createGuardedRouter } from "../guarded-router";
import { createAExtension } from "./a";
import { createBExtension } from "./b";
import { createCExtension } from "./c";
import { createDExtension } from "./d";
import { createEExtension } from "./e";
import { createFExtension } from "./f";
import { createGExtension } from "./g";
import { createFixLoopExtension } from "./fix-loop";
import { connectJudge } from "../run-review/judge-link";
import { createRunReviewExtension } from "./run-review";
import type { CreateExtension, ExtensionContext } from "./types";

const LANES: readonly CreateExtension[] = [createAExtension, createBExtension, createCExtension, createDExtension, createEExtension, createFExtension, createGExtension, createFixLoopExtension, createRunReviewExtension(connectJudge)];
const BASE = "/api/evaluations";

export interface EvaluationExtensions {
  mount(router: Router): void;
  mountGuarded(use: (path: string, router: Router) => void): void;
  runsUpdated(runIds: readonly string[]): void;
  runsDeleting(runIds: readonly string[]): void;
  beginClear(): Promise<void>;
  finishClear(): void;
  close(): Promise<void>;
}

/** Waits for every lane even when one fails, because a lane still at work could write after the clear. */
async function all(work: ReadonlyArray<() => Promise<void> | undefined>): Promise<void> {
  const results = await Promise.allSettled(work.map(async run => run()));
  const failed = results.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
}

export function createEvaluationExtensions(context: ExtensionContext, create: readonly CreateExtension[] = LANES): EvaluationExtensions {
  const lanes = create.map(build => build(context));
  return {
    mount(router) { for (const lane of lanes) lane.mount?.(router); },
    mountGuarded(use) {
      for (const lane of lanes) lane.mountGuarded?.((path, bodyLimit, register) => use(BASE + path, createGuardedRouter(context.authority, { base: BASE + path, bodyLimit, register })));
    },
    runsUpdated(runIds) {
      if (!runIds.length) return;
      for (const lane of lanes) try { lane.runsUpdated?.(runIds); } catch (error) { console.error("[runphantom] An evaluation extension failed on a run update.", error); }
    },
    runsDeleting(runIds) { for (const lane of lanes) lane.runsDeleting?.(runIds); },
    beginClear: () => all(lanes.map(lane => () => lane.beginClear?.())),
    finishClear() { for (const lane of lanes) lane.finishClear?.(); },
    close: () => all(lanes.map(lane => () => lane.close?.())),
  };
}
