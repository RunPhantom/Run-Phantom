import { useSyncExternalStore } from "react";
import { z } from "zod";
import { ApiError, apiJson, apiJsonOrNull, jsonInit } from "./request";
import { maskForSummary, PROVIDER_SUMMARY, summaryContent, type ProviderSummaryConsent, type ProviderSummaryResult } from "../../../src/summary-protocol";
import { quotedQuestion } from "../utils/run-summary";
import type { LiveEvent, Run, Span, SubAgent } from "../utils/types";
export const SAVED_RUNS_REFRESH_EVENT = "runphantom:saved-runs:updated";

const optionalStringSchema = z.preprocess(
  value => typeof value === "string" && value.length > 0 ? value : undefined,
  z.string().optional(),
);

const nullableStringSchema = z.preprocess(
  value => typeof value === "string" ? value : null,
  z.string().nullable(),
);

const savedSignalSchema = z.object({
  id: z.string(),
  name: z.string(),
  score: z.number().optional(),
});

type SavedSignal = z.infer<typeof savedSignalSchema>;

const savedSignalsSchema = z.array(
  z.unknown().transform(value => {
    const parsed = savedSignalSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  }),
).transform(signals => signals.filter((signal): signal is SavedSignal => signal !== null));

const savedEventSchema = z.object({
  id: z.string(),
  event_name: z.preprocess(value => typeof value === "string" ? value : "", z.string()),
  user_id: nullableStringSchema,
  convo_id: nullableStringSchema,
  timestamp: z.preprocess(value => typeof value === "string" ? value : "", z.string()),
  user_input: nullableStringSchema,
  assistant_output: nullableStringSchema,
  signals: z.preprocess(value => value ?? undefined, savedSignalsSchema.optional()),
  properties: z.preprocess(
    value => value ?? undefined,
    z.record(z.string(), z.unknown()).optional(),
  ),
  saved_at: z.number().catch(() => Date.now()),
  summary: optionalStringSchema,
  folder: optionalStringSchema,
});

export type SavedEvent = z.infer<typeof savedEventSchema>;

const savedAnnotationPreviewSchema = z.object({
  id: z.string(),
  kind: z.enum(["issue", "good", "note"]),
  note: z.string().nullable(),
  source: z.enum(["user", "claude-code", "codex", "opencode"]),
  span_id: z.string().nullable(),
  created_at: z.number(),
});

export type SavedAnnotationPreview = z.infer<typeof savedAnnotationPreviewSchema>;

const folderEntrySchema = z.object({
  name: z.string(),
  color: z.string(),
});

type FolderEntry = z.infer<typeof folderEntrySchema>;

const savedRunsPayloadSchema = z.object({
  events: z.array(z.unknown()).optional(),
  folders: z.array(z.unknown()).optional(),
});

const spanCacheSchema: z.ZodType<Span> = z.object({
  id: z.string(),
  run_id: z.string(),
  parent_span_id: z.string().nullable(),
  name: z.string(),
  span_type: z.string().nullable(),
  status: z.string(),
  input_payload: z.string().nullable(),
  output_payload: z.string().nullable(),
  start_time_ms: z.number(),
  end_time_ms: z.number().nullable(),
  duration_ms: z.number().nullable(),
  model: z.string().nullable(),
  provider: z.string().nullable(),
  input_tokens: z.number().nullable(),
  output_tokens: z.number().nullable(),
  attributes: z.string().nullable(),
  normalized: z.custom<Span["normalized"]>().optional(),
});

interface SavedData {
  events: SavedEvent[];
  folders: FolderEntry[];
}

interface CacheState extends SavedData {
  loaded: boolean;
  loading: boolean;
  /** Why the first load failed. While it is set only an explicit retry or a change loads again. */
  loadError: string | null;
  changeError: string | null;
  version: number;
}

type Change = (data: SavedData) => SavedData;

// What the screen shows: `stored` with every change still waiting for the server applied on top. Dropping a refused
// change therefore restores what is stored without undoing later ones.
const state: CacheState = { loaded: false, loading: false, loadError: null, changeError: null, version: 0, events: [], folders: [] };
let stored: SavedData = { events: [], folders: [] };
const pending: Change[] = [];

// Changes reach the server one at a time, in the order they were made.
let queue: Promise<unknown> = Promise.resolve();
let queued = 0;
let failures: string[] = [];

// A load that began before a change settled may not contain it, so its token is retired and a new load follows.
let loadToken = 0;
let activeLoad: Promise<void> = Promise.resolve();

function emitSavedRunsChanged() {
  const { events, folders } = pending.reduce((data, change) => change(data), stored);
  state.events = events;
  state.folders = folders;
  state.version += 1;
  window.dispatchEvent(new Event(SAVED_RUNS_REFRESH_EVENT));
}

export function subscribeSavedRuns(listener: () => void): () => void {
  const handler = () => listener();
  window.addEventListener(SAVED_RUNS_REFRESH_EVENT, handler);
  return () => {
    window.removeEventListener(SAVED_RUNS_REFRESH_EVENT, handler);
  };
}

function getSnapshot() {
  ensureSavedRunsLoaded();
  return state.version;
}

function getServerSnapshot() {
  return state.version;
}

function parseSavedEvent(value: unknown): SavedEvent | null {
  const parsed = savedEventSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function parseFolderEntry(value: unknown): FolderEntry | null {
  const parsed = folderEntrySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function parseServerPayload(payload: unknown): SavedData {
  const parsed = savedRunsPayloadSchema.safeParse(payload);
  if (!parsed.success) throw new Error("the saved run list could not be read");
  return {
    events: (parsed.data.events ?? [])
      .map(parseSavedEvent)
      .filter((event): event is SavedEvent => event !== null)
      .sort((a, b) => b.saved_at - a.saved_at),
    folders: (parsed.data.folders ?? [])
      .map(parseFolderEntry)
      .filter((folder): folder is FolderEntry => folder !== null),
  };
}

// Later changes wait for this one, so a request that never answers must end.
const REQUEST_LIMIT_MS = 10_000;

class UnansweredError extends Error {
  constructor() { super(`the local service did not answer within ${REQUEST_LIMIT_MS / 1000} seconds`); }
}

async function savedRequest(path: string, init?: RequestInit): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { reject(new UnansweredError()); controller.abort(); }, REQUEST_LIMIT_MS);
  });
  try {
    return await Promise.race([apiJson<unknown>(path, { ...init, signal: controller.signal }), limit]);
  } finally {
    clearTimeout(timer);
  }
}

function failureReason(cause: unknown): string {
  if (cause instanceof TypeError) return "the local service could not be reached";
  if (cause instanceof ApiError && /^API error \d+$/.test(cause.message)) return `the local service answered with HTTP ${cause.status}`;
  return cause instanceof Error && cause.message ? cause.message.replace(/\.$/, "") : "the local service did not answer";
}

function loadFromServer(): Promise<void> {
  const token = ++loadToken;
  state.loading = true;
  activeLoad = (async () => {
    try {
      const data = parseServerPayload(await savedRequest("/api/saved-runs"));
      if (token !== loadToken) return;
      stored = data;
      state.loaded = true;
      state.loadError = null;
    } catch (cause) {
      if (token !== loadToken) return;
      // After a first success, a failed refresh keeps the last list the server confirmed.
      if (!state.loaded) state.loadError = failureReason(cause);
    }
    state.loading = false;
    emitSavedRunsChanged();
  })();
  return activeLoad;
}

function ensureSavedRunsLoaded() {
  // Snapshots call this on every render, so a failed load must not start another.
  if (!state.loaded && !state.loading && state.loadError === null) void loadFromServer();
}

export async function retrySavedRunsLoad(): Promise<boolean> {
  if (!state.loaded && !state.loading) {
    void loadFromServer();
    emitSavedRunsChanged();
  }
  await activeLoad;
  return state.loaded;
}

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  if (queued++ === 0) {
    failures = [];
    state.changeError = null;
  }
  const result = queue.then(work);
  queue = result.catch(() => {}).then(() => {
    if (--queued === 0) void loadFromServer();
  });
  return result;
}

/** Shows `change` at once, then keeps the part of it that `send` reports as stored; resolves to whether that was all of it. */
function submit(change: Change, send: () => Promise<{ stored?: Change; error?: string }>): Promise<boolean> {
  pending.push(change);
  const result = enqueue(async () => {
    const outcome = await send();
    if (outcome.stored) stored = outcome.stored(stored);
    if (outcome.error) {
      failures.push(outcome.error);
      state.changeError = failures.length === 1 ? failures[0]!
        : `${failures.length} changes to saved runs were not stored. ${failures[0]}`;
    }
    pending.splice(pending.indexOf(change), 1);
    loadToken += 1;
    emitSavedRunsChanged();
    return !outcome.error;
  });
  emitSavedRunsChanged();
  return result;
}

function refusal(failure: string, cause: unknown): string {
  // The server may have stored a change it did not answer; the reload after the queue shows which.
  return `${failure}: ${failureReason(cause)}.${cause instanceof UnansweredError ? " Check the list before trying again." : ""}`;
}

function mutate(failure: string, change: Change, request: () => Promise<unknown>): Promise<boolean> {
  return submit(change, () => request().then(() => ({ stored: change }), (cause: unknown) => ({ error: refusal(failure, cause) })));
}

export function useSavedRunsLoad(): Pick<CacheState, "loaded" | "loading" | "loadError"> {
  useSyncExternalStore(subscribeSavedRuns, getSnapshot, getServerSnapshot);
  return { loaded: state.loaded, loading: state.loading, loadError: state.loadError };
}

export function getSavedChangeError(): string | null {
  return state.changeError;
}

export function dismissSavedChangeError() {
  state.changeError = null;
  emitSavedRunsChanged();
}

export function useSavedRuns() {
  useSyncExternalStore(subscribeSavedRuns, getSnapshot, getServerSnapshot);
  return {
    events: getSavedEvents(),
    folders: getFolders(),
    folderColors: getFolderColors(),
  };
}

export function useSavedEvent(id: string | null | undefined) {
  useSyncExternalStore(subscribeSavedRuns, getSnapshot, getServerSnapshot);
  if (!id) return null;
  return state.events.find(event => event.id === id) ?? null;
}

export function getSavedEvents(): SavedEvent[] {
  ensureSavedRunsLoaded();
  return state.events.slice();
}

export function getFolders(): string[] {
  ensureSavedRunsLoaded();
  return state.folders.map(f => f.name);
}

export function getFolderColors(): Record<string, string> {
  return Object.fromEntries(state.folders.map(f => [f.name, f.color]));
}

export function getFolderColor(folder: string): string {
  const existing = state.folders.find(f => f.name === folder);
  return existing?.color ?? "#746A75";
}

const DEFAULT_FOLDER_COLOR = "#746A75";

function withFolder(folders: FolderEntry[], name: string | undefined): FolderEntry[] {
  return !name || folders.some(f => f.name === name) ? folders : [...folders, { name, color: DEFAULT_FOLDER_COLOR }];
}

export async function addFolder(name: string): Promise<boolean> {
  if (!name) return false;
  if (state.folders.some(f => f.name === name)) return true;
  return mutate(`The folder “${name}” could not be created`,
    data => ({ ...data, folders: withFolder(data.folders, name) }),
    () => savedRequest("/api/saved-runs/folders", jsonInit("POST", { name })));
}

export function removeFolder(name: string): Promise<boolean> {
  return mutate(`The folder “${name}” could not be deleted`,
    data => ({
      folders: data.folders.filter(f => f.name !== name),
      events: data.events.map(e => e.folder === name ? { ...e, folder: undefined } : e),
    }),
    () => savedRequest(`/api/saved-runs/folders/${encodeURIComponent(name)}`, jsonInit("DELETE")));
}

/** What saving `event` adds to an entry that is already stored: a chosen folder and a new note. The rest is kept. */
function savedAdditions(existing: SavedEvent, event: SavedEvent): Partial<SavedEvent> | null {
  const patch: Partial<SavedEvent> = {};
  if (event.folder && event.folder !== existing.folder) patch.folder = event.folder;
  const note = event.properties?.annotation_preview;
  if (note) {
    patch.saved_at = event.saved_at;
    patch.properties = { ...existing.properties, annotation_preview: note };
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

export async function saveEvent(event: SavedEvent): Promise<boolean> {
  const shown = state.events.find(e => e.id === event.id);
  if (shown && !savedAdditions(shown, event)) return true;
  const path = `/api/saved-runs/events/${encodeURIComponent(event.id)}`;
  return mutate(event.properties?.annotation_preview ? "The note is on the run, but Saved could not be updated" : "The run could not be saved",
    data => ({
      events: data.events.some(e => e.id === event.id)
        ? data.events.map(e => e.id === event.id ? { ...e, ...savedAdditions(e, event) } : e)
        : [event, ...data.events],
      folders: withFolder(data.folders, event.folder),
    }),
    async () => {
      // PUT replaces the whole entry, and this page's list may be missing or old, so read what is stored first.
      stored = parseServerPayload(await savedRequest("/api/saved-runs"));
      const existing = stored.events.find(e => e.id === event.id);
      if (!existing) return savedRequest(path, jsonInit("PUT", event));
      const additions = savedAdditions(existing, event);
      return additions && savedRequest(path, jsonInit("PATCH", additions));
    });
}

/** The server drops the run's cached trace together with the bookmark. */
export function removeSavedEvent(id: string): Promise<boolean> {
  return mutate("The run could not be removed from Saved",
    data => ({ ...data, events: data.events.filter(e => e.id !== id) }),
    () => savedRequest(`/api/saved-runs/events/${encodeURIComponent(id)}`, jsonInit("DELETE")));
}

/** Runs `work` over `items` with at most `limit` in flight, keeping results in input order. */
export async function mapLimited<T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>, signal?: AbortSignal): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      signal?.throwIfAborted();
      const index = next++;
      results[index] = await work(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// The most a browser opens to one origin, so a bulk change goes as fast as the server answers.
const BULK_REQUESTS = 6;

/** Sends one request per run, a few at a time. Once one goes unanswered the rest are not sent, or each would wait as long. */
async function sendEach(ids: readonly string[], send: (id: string) => Promise<unknown>): Promise<{ accepted: Set<string>; cause: unknown }> {
  let cause: unknown;
  let unanswered = false;
  const accepted = new Set<string>();
  await mapLimited(ids, BULK_REQUESTS, async id => {
    if (unanswered) return;
    try {
      await send(id);
      accepted.add(id);
    } catch (error) {
      cause ??= error;
      unanswered ||= error instanceof UnansweredError;
    }
  });
  return { accepted, cause };
}

/** Removes each bookmark on the server and only then locally; throws with a count when any removal fails. */
export async function removeSavedEvents(ids: readonly string[]): Promise<void> {
  const removed = await enqueue(async () => {
    const { accepted } = await sendEach(ids, id => savedRequest(`/api/saved-runs/events/${encodeURIComponent(id)}`, jsonInit("DELETE")));
    stored = { ...stored, events: stored.events.filter(event => !accepted.has(event.id)) };
    loadToken += 1;
    emitSavedRunsChanged();
    return accepted;
  });
  await queue;
  await activeLoad;
  const failed = ids.length - removed.size;
  if (failed > 0) {
    throw new Error(`${failed} of ${ids.length} saved ${ids.length === 1 ? "run" : "runs"} could not be removed. They are still saved; try again.`);
  }
}

/** One change however many runs it moves, so the list is redrawn when it starts and ends, not once per run. */
export function moveSavedEvents(ids: readonly string[], folder: string | undefined): Promise<boolean> {
  const move = (moved: ReadonlySet<string>): Change => data => ({
    events: data.events.map(event => moved.has(event.id) ? { ...event, folder } : event),
    folders: moved.size > 0 ? withFolder(data.folders, folder) : data.folders,
  });
  return submit(move(new Set(ids)), async () => {
    const { accepted, cause } = await sendEach(ids, id =>
      savedRequest(`/api/saved-runs/events/${encodeURIComponent(id)}`, jsonInit("PATCH", { folder: folder ?? null })));
    const failed = ids.length - accepted.size;
    const what = ids.length === 1 ? "The run" : `${failed} of ${ids.length} saved runs`;
    return { stored: move(accepted), error: failed > 0 ? refusal(`${what} could not be moved`, cause) : undefined };
  });
}

export async function updateSavedEvent(id: string, patch: Partial<SavedEvent>): Promise<boolean> {
  if (!state.events.some(e => e.id === id)) return false;
  const serverPatch: Record<string, unknown> = { ...patch };
  if (Object.prototype.hasOwnProperty.call(patch, "folder") && patch.folder == null) {
    serverPatch.folder = null;
  }
  return mutate("folder" in patch ? "The run could not be moved" : "The saved run could not be updated",
    data => ({
      events: data.events.map(event => event.id === id ? { ...event, ...patch } : event),
      folders: withFolder(data.folders, patch.folder),
    }),
    () => savedRequest(`/api/saved-runs/events/${encodeURIComponent(id)}`, jsonInit("PATCH", serverPatch)));
}

export function isEventSaved(id: string): boolean {
  ensureSavedRunsLoaded();
  return state.events.some(e => e.id === id);
}

/** False while the bookmark is only on screen. Leaving the page then can still lose it. */
export function isEventStored(id: string): boolean {
  // A removal may still be waiting before the new bookmark, so the run must be there after every waiting change too.
  const holds = (data: SavedData) => data.events.some(event => event.id === id);
  let data = stored;
  return holds(data) && pending.every(change => holds(data = change(data)));
}

export type SummarySource = "local" | "provider";
export function savedSummarySource(event: SavedEvent): SummarySource | null {
  const source = event.properties?.summary_source;
  return source === "local" || source === "provider" ? source : null;
}

/** The deterministic summary written on this machine, kept after a provider summary replaces it. */
export function savedLocalSummary(event: SavedEvent): string | null {
  const kept = event.properties?.local_summary;
  if (typeof kept === "string" && kept.trim()) return kept;
  return savedSummarySource(event) === "local" && event.summary ? event.summary : null;
}

/** Exactly what a provider summary sends; shown before the user confirms. Each field is masked before it is cut, because half a key is not recognized. */
export function providerSummaryContent(event: SavedEvent): string {
  const max = PROVIDER_SUMMARY.maxFieldChars;
  const input = event.user_input ? maskForSummary(event.user_input) : null;
  // The stored summary quotes the start of the request as it was written, so a key can be cut there as well.
  const steps = event.user_input && input ? savedLocalSummary(event)?.replace(quotedQuestion(event.user_input), () => quotedQuestion(input)) : savedLocalSummary(event);
  const content = [
    `Event: ${event.event_name}`,
    steps ? `Recorded steps: ${steps}` : null,
    input ? `User: ${input.slice(0, max)}` : null,
    event.assistant_output ? `Assistant: ${maskForSummary(event.assistant_output).slice(0, max)}` : null,
    event.signals?.length ? `Signals: ${event.signals.map(s => s.name).join(", ")}` : null,
  ].filter(Boolean).join("\n\n");
  return summaryContent(content);
}

/** Sends the run excerpt to the provider only after the user confirmed in the UI. */
export async function requestProviderSummary(event: SavedEvent): Promise<ProviderSummaryResult> {
  const content = providerSummaryContent(event);
  const consent: ProviderSummaryConsent = { provider: PROVIDER_SUMMARY.provider, model: PROVIDER_SUMMARY.model };
  const result = await apiJson<ProviderSummaryResult>("/api/summarize", jsonInit("POST", { content, consent }));
  if (result.summary) {
    const localSummary = savedLocalSummary(event);
    void updateSavedEvent(event.id, { summary: result.summary, properties: { ...event.properties, summary_source: "provider", ...(localSummary ? { local_summary: localSummary } : {}) } });
  }
  return result;
}

export async function setLocalRunCache(id: string, data: {
  run: Run;
  spans: Span[];
  liveEvents?: LiveEvent[];
  subAgents?: SubAgent[];
}): Promise<void> {
  await apiJsonOrNull(`/api/saved-runs/cache/${encodeURIComponent(id)}`, jsonInit("PUT", {
    type: "local",
    run: data.run,
    spans: data.spans,
    liveEvents: data.liveEvents,
    subAgents: data.subAgents,
  })).catch(() => null);
}

export function getSavedAnnotationPreview(event: SavedEvent): SavedAnnotationPreview | null {
  const parsed = savedAnnotationPreviewSchema.safeParse(event.properties?.annotation_preview);
  return parsed.success ? parsed.data : null;
}

export function annotationKindLabel(kind: SavedAnnotationPreview["kind"]): string {
  if (kind === "issue") return "Issue";
  if (kind === "good") return "Good";
  return "Note";
}

ensureSavedRunsLoaded();
