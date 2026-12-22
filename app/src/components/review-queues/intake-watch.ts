import { UNAVAILABLE_EVIDENCE } from "../../../../src/evaluations/protocol";
import { redactText } from "../../../../src/verification/serialization";
import { INTAKE_LIMITS, ReviewRequestError, type IntakeOptions, type ReviewQueuesClient } from "./client";

const MAX_STALE_RETRIES = 3;

interface WatchEvents {
  onSaved: (total: number) => Promise<void>;
  onStop: (message: string, failed: boolean) => void;
}

export function intakeError(error: unknown) {
  return error instanceof ReviewRequestError ? error.message : "Could not confirm intake. Refresh the queue before retrying.";
}

/** Keep in step with parseId in src/evaluations/validation.ts. The server rejects a whole batch over one such ID. */
function usableId(id: unknown): id is string {
  return typeof id === "string" && !!id.trim() && id.length <= 128 && !id.includes(String.fromCharCode(0))
    && redactText(id) === id && !UNAVAILABLE_EVIDENCE.test(id);
}

/** One visible session. No polling, persisted rules or catch-up after a disconnect. */
export function watchIntake(queueId: string, options: IntakeOptions,
  api: Pick<ReviewQueuesClient, "previewIntake" | "addIntake">, events: WatchEvents) {
  const controller = new AbortController(), { signal } = controller;
  const pending = new Set<string>();
  let added = 0, stale = 0, running = false, submitted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function stop(reason?: string, failed = false) {
    if (signal.aborted) return;
    controller.abort();
    clearTimeout(timer);
    pending.clear();
    if (reason) events.onStop(reason + (submitted ? " A submitted batch may still finish saving." : ""), failed);
  }

  function schedule() {
    if (!running && !timer && pending.size && !signal.aborted) timer = setTimeout(flush, 500);
  }

  function enqueue(ids: Iterable<string>) {
    for (const id of ids) {
      pending.add(id);
      if (pending.size > INTAKE_LIMITS.RECENT) return stop("Too many updates. Preview recent runs to catch up.", true);
    }
  }

  async function flush() {
    timer = undefined;
    if (signal.aborted) return;
    running = true;
    const runIds = [...pending], batch = { ...options, limit: options.limit - added, runIds };
    pending.clear();
    try {
      const preview = await api.previewIntake(queueId, batch, signal);
      if (signal.aborted) return;
      if (!preview.queueSlots) return stop("Queue full. Remove items before starting another watch.", true);
      if (!preview.candidates.length) return;
      submitted = true;
      const receipt = await api.addIntake(queueId, batch, preview.candidates, signal);
      submitted = false;
      stale = 0;
      if (signal.aborted) return;
      added += receipt.itemIds.length;
      await events.onSaved(added);
      if (added >= options.limit) stop("Draft limit reached.");
      else if (receipt.itemIds.length >= preview.queueSlots) stop("Queue full.");
    } catch (error) {
      const refused = error instanceof ReviewRequestError && error.code === "stale_preview";
      if (refused) submitted = false;
      // A late span can land between the preview and the save. Nothing was saved, so sample the same runs again.
      if (refused && ++stale <= MAX_STALE_RETRIES) enqueue(runIds);
      else stop(intakeError(error), true);
    } finally {
      running = false;
      schedule();
    }
  }

  function receive(runIds: unknown) {
    if (signal.aborted || !Array.isArray(runIds)) return;
    enqueue(runIds.filter(usableId));
    schedule();
  }

  return { receive, stop };
}
