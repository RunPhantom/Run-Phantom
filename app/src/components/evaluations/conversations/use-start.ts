import { useRef, useState } from "react";
import type { ConversationRecord } from "../../../api/evaluations-e";
import { ApiError } from "../../../api/request";
import { useIsCurrent } from "../../../pages/evaluations/workspace";

/**
 * Sends a start request once. When the answer is lost, trying again with the same choices uses the same key, so the
 * daemon returns the conversation that already runs instead of starting a second one.
 */
export function useStart<T extends { operationKey: string }>(send: (request: T) => Promise<ConversationRecord>, onStarted: (run: ConversationRecord) => void) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), key = useRef<{ signature: string; key: string } | null>(null), isCurrent = useIsCurrent();
  async function start(options: Omit<T, "operationKey">) {
    if (busy) return;
    const signature = JSON.stringify(options);
    if (key.current?.signature !== signature) key.current = { signature, key: crypto.randomUUID() };
    setBusy(true); setError("");
    try {
      const run = await send({ ...options, operationKey: key.current.key } as T);
      key.current = null;
      if (isCurrent()) onStarted(run);
    } catch (cause) {
      if (!isCurrent()) return;
      const message = cause instanceof Error ? cause.message : "The conversation could not start.";
      setError(cause instanceof ApiError ? message : `${message} The agent may have received the first turn. Trying again will not send it twice.`);
    } finally { if (isCurrent()) setBusy(false); }
  }
  return { start, busy, error, clearError: () => setError("") };
}
