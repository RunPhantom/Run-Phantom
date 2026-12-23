import { useState, type RefObject } from "react";
import type { ConversationRecord } from "../../../api/evaluations-e";
import { ApiError } from "../../../api/request";
import { useIsCurrent } from "../../../pages/evaluations/workspace";

/** The key of a request whose answer never came. It lives above the dialog, so closing the dialog does not forget it. */
export type Unanswered = RefObject<{ signature: string; key: string } | null>;

/**
 * Sends a start request once. When the answer is lost, `find` looks for the conversation that may have started, and
 * trying again with the same choices uses the same key, so the daemon can never start a second one.
 */
export function useStart<T extends { operationKey: string }>({ send, onStarted, onRefused, unanswered, find }: {
  send: (request: T) => Promise<ConversationRecord>; onStarted: (run: ConversationRecord) => void;
  /** The agent or its policy may have changed since it was read. */
  onRefused: () => void;
  unanswered: Unanswered; find: () => Promise<ConversationRecord | null>;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), isCurrent = useIsCurrent();
  async function start(options: Omit<T, "operationKey">) {
    if (busy) return;
    const signature = JSON.stringify(options);
    if (unanswered.current?.signature !== signature) unanswered.current = { signature, key: crypto.randomUUID() };
    setBusy(true); setError("");
    try {
      const run = await send({ ...options, operationKey: unanswered.current.key } as T);
      unanswered.current = null;
      if (isCurrent()) onStarted(run);
    } catch (cause) {
      if (cause instanceof ApiError) { unanswered.current = null; if (isCurrent()) { setError(cause.message); if (cause.status === 409) onRefused(); } return; }
      const started = await find().catch(() => null);
      if (started) unanswered.current = null;
      if (!isCurrent()) return;
      if (started) onStarted(started);
      else setError("No answer came from Run Phantom. The agent may have received the first message. Trying again will not send it twice.");
    } finally { if (isCurrent()) setBusy(false); }
  }
  return { start, busy, error, clearError: () => setError("") };
}
