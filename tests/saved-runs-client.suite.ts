import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SavedEvent } from "../app/src/api/saved-runs";

type Client = typeof import("../app/src/api/saved-runs");
type Call = { method: string; path: string; body: Record<string, unknown> | undefined };
type Folder = { name: string; color: string };

const globals = globalThis as unknown as { window?: unknown; fetch: unknown };
const original = { window: globals.window, fetch: globals.fetch, setTimeout: globalThis.setTimeout };

let calls: Call[];
let server: { events: SavedEvent[]; folders: Folder[] };
/** Decides a request before the fake server acts on it: a status refuses it, "drop" loses the connection, a response replaces the answer. */
type Outcome = number | "drop" | Response | void;
let intercept: (call: Call) => Promise<Outcome> | Outcome;

const run = (id: string, folder?: string): SavedEvent => ({
  id, event_name: "agent", user_id: null, convo_id: null, timestamp: "2026-01-01T00:00:00.000Z",
  user_input: null, assistant_output: null, saved_at: id.charCodeAt(0), folder,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function answer({ method, path, body }: Call): Response {
  const name = decodeURIComponent(path.split("/").pop()!);
  const addFolder = (folder: unknown) => {
    if (typeof folder === "string" && !server.folders.some(f => f.name === folder)) server.folders = [...server.folders, { name: folder, color: "#112233" }];
  };
  if (path === "/api/saved-runs") return json(server);
  if (path === "/api/saved-runs/folders") { addFolder(body!.name); return json({ folder: { name: body!.name, color: "#112233" } }); }
  if (path.startsWith("/api/saved-runs/folders/")) {
    server = { folders: server.folders.filter(f => f.name !== name), events: server.events.map(e => e.folder === name ? { ...e, folder: undefined } : e) };
    return json({ ok: true });
  }
  if (method === "DELETE") { server.events = server.events.filter(e => e.id !== name); return json({ ok: true }); }
  if (method === "PUT") server.events = [...server.events.filter(e => e.id !== name), body as unknown as SavedEvent];
  else {
    if (!server.events.some(e => e.id === name)) return json({ error: "Not saved" }, 404);
    server.events = server.events.map(e => e.id === name ? { ...e, ...body, folder: ("folder" in body! ? body.folder ?? undefined : e.folder) as string | undefined } : e);
  }
  addFolder(body!.folder);
  return json({ event: server.events.find(e => e.id === name) });
}

beforeEach(() => {
  calls = [];
  server = { events: [run("a", "Kept"), run("b")], folders: [{ name: "Kept", color: "#445566" }] };
  intercept = () => {};
  globals.window = new EventTarget();
  globals.fetch = async (input: string, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? "GET", path: input, body: init?.body ? JSON.parse(init.body as string) as Record<string, unknown> : undefined };
    calls.push(call);
    const outcome = await intercept(call);
    if (outcome === "drop") throw new TypeError("Failed to fetch");
    if (outcome instanceof Response) return outcome;
    if (typeof outcome === "number") return json({ error: "disk full" }, outcome);
    return answer(call);
  };
});
afterEach(() => { globals.window = original.window; globals.fetch = original.fetch; globalThis.setTimeout = original.setTimeout; });

let copies = 0;
/** Each test gets its own module, because the client keeps one cache per page. */
const client = async () => await import(`../app/src/api/saved-runs.ts?copy=${++copies}`) as Client;
const settle = () => Bun.sleep(20);
const loadedClient = async () => { const api = await client(); await settle(); calls = []; return api; };
const ids = (api: Client) => api.getSavedEvents().map(event => event.id).sort();
const folderOf = (api: Client, id: string) => api.getSavedEvents().find(event => event.id === id)?.folder;
const mutations = () => calls.filter(call => call.method !== "GET");
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

describe("a refused change to saved runs", () => {
  const changes: Array<[string, (api: Client) => unknown, string]> = [
    ["save", api => api.saveEvent(run("c", "New")), "The run could not be saved"],
    ["remove", api => api.removeSavedEvent("a"), "The run could not be removed from Saved"],
    ["move", api => api.updateSavedEvent("b", { folder: "New" }), "The run could not be moved"],
    ["edit", api => api.updateSavedEvent("b", { summary: "New" }), "The saved run could not be updated"],
    ["add folder", api => api.addFolder("New"), "The folder “New” could not be created"],
    ["delete folder", api => api.removeFolder("Kept"), "The folder “Kept” could not be deleted"],
  ];
  for (const [refusal, reason] of [[500, "disk full"], ["drop", "the local service could not be reached"]] as const) {
    test.each(changes)(`${refusal}: %s shows at once, then restores what is stored and says why`, async (name, change, message) => {
      const api = await loadedClient();
      const before = { events: api.getSavedEvents(), folders: api.getFolders() };
      // With the connection gone the reload fails too, so the client must restore from what it already knew.
      intercept = call => refusal === "drop" || call.method !== "GET" ? refusal : undefined;
      const result = change(api);
      expect({ events: api.getSavedEvents(), folders: api.getFolders() }).not.toEqual(before);
      expect(await result).toBe(false);
      await settle();
      expect({ events: api.getSavedEvents(), folders: api.getFolders() }).toEqual(before);
      expect(api.getSavedChangeError()).toBe(`${message}: ${reason}.`);
      // A save reads the list first and sends nothing when that fails.
      expect(mutations()).toHaveLength(name === "save" && refusal === "drop" ? 0 : 1);
    });
  }

  test("does not undo a later change, whichever run each touches", async () => {
    const api = await loadedClient();
    const held = gate();
    intercept = async call => {
      if (call.method === "PATCH" && call.body!.folder === "First") { await held.promise; return 500; }
    };
    const first = api.updateSavedEvent("b", { folder: "First" });
    const second = api.updateSavedEvent("b", { folder: "Second" });
    const third = api.saveEvent(run("c"));
    expect(folderOf(api, "b")).toBe("Second");
    held.release();
    expect(await first).toBe(false);
    expect(folderOf(api, "b")).toBe("Second");
    expect(ids(api)).toEqual(["a", "b", "c"]);
    expect(await Promise.all([second, third])).toEqual([true, true]);
    await settle();
    expect(folderOf(api, "b")).toBe("Second");
    expect(ids(api)).toEqual(["a", "b", "c"]);
    expect(api.getFolders()).toEqual(["Kept", "Second"]);
    expect(api.getSavedChangeError()).toBe("The run could not be moved: disk full.");
  });

  test("in a burst reports one error with the count, and the next change clears it", async () => {
    const api = await loadedClient();
    intercept = call => call.method === "PATCH" ? 500 : undefined;
    expect(await Promise.all([api.updateSavedEvent("a", { folder: "X" }), api.updateSavedEvent("b", { folder: "X" })])).toEqual([false, false]);
    await settle();
    expect(api.getSavedChangeError()).toBe("2 changes to saved runs were not stored. The run could not be moved: disk full.");
    expect(api.getFolders()).toEqual(["Kept"]);
    intercept = () => {};
    expect(await api.updateSavedEvent("b", { folder: "X" })).toBe(true);
    expect(api.getSavedChangeError()).toBeNull();
    api.dismissSavedChangeError();
    expect(api.getSavedChangeError()).toBeNull();
  });
});

test("changes to one run reach the server in the order they were made", async () => {
  const api = await loadedClient();
  const held = gate();
  intercept = async call => { if (call.body?.folder === "First") await held.promise; };
  void api.updateSavedEvent("b", { folder: "First" });
  const last = api.updateSavedEvent("b", { folder: "Last" });
  await settle();
  expect(mutations()).toHaveLength(1);
  held.release();
  await last;
  expect(server.events.find(event => event.id === "b")?.folder).toBe("Last");
});

test("a list read before a change settled does not bring back the old state", async () => {
  const held = gate();
  const beforeSave = json(server);
  let first = true;
  intercept = async call => {
    if (call.path !== "/api/saved-runs" || !first) return;
    first = false;
    await held.promise;
    return beforeSave;
  };
  const api = await client();
  const shown: string[][] = [];
  expect(await api.saveEvent(run("c"))).toBe(true);
  api.subscribeSavedRuns(() => shown.push(ids(api)));
  held.release();
  await settle();
  expect(ids(api)).toEqual(["a", "b", "c"]);
  expect(shown.every(list => list.includes("c"))).toBe(true);
});

test("bulk removal still throws its own count and keeps the refused run", async () => {
  const api = await loadedClient();
  intercept = call => call.method === "DELETE" && call.path.endsWith("/a") ? 500 : undefined;
  const refused = await api.removeSavedEvents(["a", "b"]).then(() => null, (cause: Error) => cause.message);
  expect(refused).toBe("1 of 2 saved runs could not be removed. They are still saved; try again.");
  expect(ids(api)).toEqual(["a"]);
  expect(api.getSavedChangeError()).toBeNull();
});

test("a new bookmark counts as stored only after the server has it", async () => {
  const api = await loadedClient(), { promise, release } = gate();
  intercept = async call => { if (call.method === "PUT") await promise; };
  const result = api.saveEvent(run("c"));
  await settle();
  expect([api.isEventSaved("c"), api.isEventStored("c")]).toEqual([true, false]);
  release();
  expect(await result).toBe(true);
  expect(api.isEventStored("c")).toBe(true);
});

test("a run saved again while its removal still waits does not count as stored", async () => {
  const api = await loadedClient(), { promise, release } = gate();
  intercept = async call => { if (call.method === "DELETE") await promise; };
  expect(api.isEventStored("a")).toBe(true);
  const removed = api.removeSavedEvent("a"), again = api.saveEvent(run("a"));
  await settle();
  expect([api.isEventSaved("a"), api.isEventStored("a")]).toEqual([true, false]);
  release();
  expect(await Promise.all([removed, again])).toEqual([true, true]);
  expect(api.isEventStored("a")).toBe(true);
});

describe("a request that never answers", () => {
  const LIMIT_MS = 10_000;
  const never = () => new Promise<never>(() => {});
  // The request limit passes in 10 ms; every other timer keeps its length.
  beforeEach(() => {
    globalThis.setTimeout = ((handler: () => void, ms?: number) => original.setTimeout(handler, ms === LIMIT_MS ? 10 : ms)) as typeof setTimeout;
  });

  test("is given up and reported, and later changes still reach the server", async () => {
    const api = await loadedClient();
    intercept = call => call.method === "PATCH" && call.path.endsWith("/a") ? never() : undefined;
    const hung = api.updateSavedEvent("a", { folder: "New" });
    const later = [api.removeSavedEvent("b"), api.saveEvent(run("c"))];
    await Bun.sleep(60);
    expect(server.events.map(event => event.id).sort()).toEqual(["a", "c"]);
    expect(await hung).toBe(false);
    expect(await Promise.all(later)).toEqual([true, true]);
    expect(folderOf(api, "a")).toBe("Kept");
    expect(ids(api)).toEqual(["a", "c"]);
    expect(api.getSavedChangeError()).toBe("The run could not be moved: the local service did not answer within 10 seconds. Check the list before trying again.");
  });

  test("shows the change after all when the server had stored it", async () => {
    const api = await loadedClient();
    intercept = call => {
      if (call.method !== "PATCH") return;
      answer(call);
      return never();
    };
    void api.updateSavedEvent("b", { folder: "New" });
    await Bun.sleep(60);
    expect(folderOf(api, "b")).toBe("New");
    expect(api.getFolders()).toEqual(["Kept", "New"]);
  });

  test("ends the first list read with an error that Retry can clear", async () => {
    intercept = never;
    const api = await client();
    await Bun.sleep(60);
    expect(calls).toHaveLength(1);
    intercept = () => {};
    expect(await api.retrySavedRunsLoad()).toBe(true);
    expect(ids(api)).toEqual(["a", "b"]);
  });

  test("stops a bulk change instead of waiting once per run", async () => {
    server.events = Array.from({ length: 40 }, (_, index) => run(`r${index}`));
    const api = await loadedClient();
    intercept = call => call.method === "GET" ? undefined : never();
    const all = ids(api);
    const moved = api.moveSavedEvents(all, "New");
    const removed = api.removeSavedEvents(all).then(() => null, (cause: Error) => cause.message);
    await Bun.sleep(80);
    expect(mutations()).toHaveLength(12);
    expect(await moved).toBe(false);
    expect(await removed).toBe("40 of 40 saved runs could not be removed. They are still saved; try again.");
    expect(ids(api)).toEqual(all);
  });
});

describe("a bulk move", () => {
  const all = Array.from({ length: 200 }, (_, index) => `r${index}`);
  beforeEach(() => { server.events = all.map(id => run(id)); });

  test("is one change with a few requests in flight and a fixed number of redraws", async () => {
    const api = await loadedClient();
    let active = 0, most = 0, redraws = 0;
    intercept = async call => {
      if (call.method === "GET") return;
      most = Math.max(most, ++active);
      await Bun.sleep(1);
      active--;
    };
    api.subscribeSavedRuns(() => { redraws++; });
    const moving = api.moveSavedEvents(all, "New");
    expect(all.every(id => folderOf(api, id) === "New")).toBe(true);
    expect(await moving).toBe(true);
    await settle();
    expect(server.events.every(event => event.folder === "New")).toBe(true);
    expect(most).toBe(6);
    // Shown, settled, reloaded.
    expect(redraws).toBe(3);
    expect(calls.filter(call => call.method === "GET")).toHaveLength(1);
  });

  test("puts back only the refused runs and counts them", async () => {
    const api = await loadedClient();
    const later = [api.moveSavedEvents(all, "New"), api.updateSavedEvent("r7", { summary: "Later" })];
    intercept = call => call.method === "PATCH" && call.path.endsWith("7") && call.body!.folder ? 500 : undefined;
    expect(await Promise.all(later)).toEqual([false, true]);
    expect(all.filter(id => folderOf(api, id) !== "New")).toEqual(all.filter(id => id.endsWith("7")));
    await settle();
    expect(all.filter(id => folderOf(api, id) !== "New")).toEqual(all.filter(id => id.endsWith("7")));
    expect(api.getSavedEvents().find(event => event.id === "r7")?.summary).toBe("Later");
    expect(api.getSavedChangeError()).toBe("20 of 200 saved runs could not be moved: disk full.");
  });
});

describe("saving a run that is already stored", () => {
  const note = { id: "n", kind: "note", note: "Look here", source: "user", span_id: null, created_at: 1 };
  const kept = { summary: "Provider summary", properties: { summary_source: "provider", local_summary: "Steps" } };
  const rebuilt = (folder?: string, annotation?: typeof note): SavedEvent => ({
    ...run("a", folder), summary: "Local summary", saved_at: 500,
    properties: { summary_source: "local", local_summary: "Local summary", ...(annotation ? { annotation_preview: annotation } : {}) },
  });
  const stored = () => server.events.find(event => event.id === "a");
  beforeEach(() => { server.events = [{ ...run("a", "Kept"), ...kept }, run("b")]; });

  const states: Array<[string, () => Promise<Client>]> = [
    ["still loading", async () => {
      let first = true;
      intercept = call => { if (call.method === "GET" && first) { first = false; return new Promise(() => {}); } };
      return client();
    }],
    ["failed", async () => {
      intercept = () => 500;
      const api = await client();
      await settle();
      intercept = () => {};
      return api;
    }],
    ["older than another tab's save", async () => {
      const entry = stored()!;
      server.events = [run("b")];
      const api = await client();
      await settle();
      server.events = [entry, run("b")];
      return api;
    }],
  ];
  test.each(states)("keeps its folder and summary when the list is %s", async (_state, open) => {
    const api = await open();
    const before = structuredClone(stored());
    expect(await api.saveEvent(rebuilt())).toBe(true);
    expect(stored()).toEqual(before);
    await settle();
    expect(folderOf(api, "a")).toBe("Kept");
    expect(await api.saveEvent(rebuilt(undefined, note))).toBe(true);
    expect(stored()).toMatchObject({ folder: "Kept", summary: kept.summary, saved_at: 500, properties: { ...kept.properties, annotation_preview: note } });
    expect(await api.saveEvent(rebuilt("New"))).toBe(true);
    expect(stored()).toMatchObject({ folder: "New", summary: kept.summary, properties: { ...kept.properties, annotation_preview: note } });
    expect(mutations().map(call => call.method)).toEqual(["PATCH", "PATCH"]);
  });

  test("keeps it when a note follows before the first save is answered", async () => {
    intercept = () => 500;
    const api = await client();
    await settle();
    intercept = () => {};
    expect(await Promise.all([api.saveEvent(rebuilt()), api.saveEvent(rebuilt(undefined, note))])).toEqual([true, true]);
    expect(stored()).toMatchObject({ folder: "Kept", summary: kept.summary, properties: { ...kept.properties, annotation_preview: note } });
  });

  test("sends nothing and says so while the list cannot be read", async () => {
    intercept = call => call.method === "GET" ? 500 : undefined;
    const api = await client();
    await settle();
    const before = structuredClone(server);
    expect(await api.saveEvent(rebuilt())).toBe(false);
    expect(api.getSavedChangeError()).toBe("The run could not be saved: disk full.");
    await settle();
    expect(await api.saveEvent(rebuilt(undefined, note))).toBe(false);
    expect(api.getSavedChangeError()).toBe("The note is on the run, but Saved could not be updated: disk full.");
    expect(server).toEqual(before);
    expect(mutations()).toEqual([]);
  });
});

describe("a failed first load", () => {
  test("is asked for once however often the page renders, and loads on retry", async () => {
    intercept = () => 500;
    const api = await client();
    await settle();
    for (let render = 0; render < 20; render++) { api.getSavedEvents(); api.getFolders(); api.isEventSaved("a"); await Promise.resolve(); }
    await settle();
    expect(calls).toHaveLength(1);
    expect(await api.retrySavedRunsLoad()).toBe(false);
    expect(calls).toHaveLength(2);
    intercept = () => {};
    expect(await api.retrySavedRunsLoad()).toBe(true);
    expect(ids(api)).toEqual(["a", "b"]);
    expect(calls).toHaveLength(3);
  });

  test("recovers by itself after a change succeeds", async () => {
    intercept = () => "drop";
    const api = await client();
    await settle();
    intercept = () => {};
    expect(await api.saveEvent(run("c"))).toBe(true);
    await settle();
    expect(ids(api)).toEqual(["a", "b", "c"]);
  });
});
