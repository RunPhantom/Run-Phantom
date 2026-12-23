import { useSyncExternalStore } from "react";
import type { PromptRunRequest } from "../../api/evaluations-g";

/** A start that is not settled yet. It lives outside the page, because its reply can arrive after the reader has moved on. */
export interface PromptStart { request: PromptRunRequest; sending: boolean; /** No reply came, so the run may exist. */ lost: boolean; /** Why nothing was started. */ refused: string | null }
const PREFIX = "runphantom:prompt-run:", starts = new Map<string, PromptStart | null>(), listeners = new Set<() => void>();

function saved(promptId: string): PromptStart | null {
  try { const request = JSON.parse(sessionStorage.getItem(PREFIX + promptId) ?? "null") as PromptRunRequest | null; return request?.promptId === promptId && request.operationKey ? { request, sending: false, lost: true, refused: null } : null; } catch { return null; }
}
function read(promptId: string): PromptStart | null {
  if (!starts.has(promptId)) starts.set(promptId, saved(promptId));
  return starts.get(promptId)!;
}
function write(promptId: string, start: PromptStart | null): void {
  starts.set(promptId, start);
  // It survives a reload, because sending it again under a new key could pay twice.
  try { if (start && start.refused === null) sessionStorage.setItem(PREFIX + promptId, JSON.stringify(start.request)); else sessionStorage.removeItem(PREFIX + promptId); } catch { /* Kept in memory only. */ }
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const usePromptStart = (promptId: string): PromptStart | null => useSyncExternalStore(subscribe, () => read(promptId));

export function beginStart(request: PromptRunRequest): void {
  const before = read(request.promptId);
  write(request.promptId, { request, sending: true, lost: before?.request.operationKey === request.operationKey && before.lost, refused: null });
}
/** A reply to a start that was given up or cleared in the meantime changes nothing. */
export function endStart(request: PromptRunRequest, end: "started" | "lost" | { refused: string }): void {
  if (read(request.promptId)?.request.operationKey === request.operationKey) write(request.promptId, end === "started" ? null : { request, sending: false, lost: end === "lost", refused: end === "lost" ? null : end.refused });
}
export const giveUpStart = (promptId: string): void => { write(promptId, null); };
/** For a form that has shown its refusal and goes away. */
export function forgetRefusal(promptId: string): void { if (read(promptId)?.refused != null) write(promptId, null); }
export function clearStarts(): void {
  starts.clear();
  try { for (const key of Object.keys(sessionStorage)) if (key.startsWith(PREFIX)) sessionStorage.removeItem(key); } catch { /* Nothing was kept. */ }
  for (const listener of listeners) listener();
}
