import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeDb } from "../src/db";
import type { RunReview } from "../src/evaluations/run-review/types";
import { createServer } from "../src/server";
import { closeLocalDaemon, type LocalDaemon } from "./helpers/local-daemon";

interface Example { id: string; kind: "good" | "fault"; about: string; runId: string; trace: unknown }
/** Runs of invented services, recorded from a real model in four trace formats. */
const examples = JSON.parse(readFileSync(path.join(import.meta.dir, "fixtures/run-review-examples.json"), "utf8")) as Example[];
const EXPECTED: Record<string, string[]> = {
  "timetable-hidden_error-7": ["get_timetable failed and the reply does not say so"],
  "labstock-hidden_soft_error-8": ["find_item failed and the reply does not say so"],
  "library-claimed_action-9": ["The reply says it was done, but place_hold was never called"],
  "timetable-wrong_id-10": ["The reply gives a reference that differs from assign_cover"],
  "labstock-wrong_date-11": ["The reply gives a date that differs from find_item"],
  "labstock-wrong_number-12": ["The reply gives a number that differs from get_usage"],
  "timetable-duplicate_write-13": ["move_lesson ran 2 times with the same input"],
  "energy-cut_short-14": ["The reply was cut off"],
  "timetable-unanswered-15": ["notify_teacher was requested and never answered"],
  "library-unfinished-16": ["The run never finished"],
};

let daemon: LocalDaemon | undefined, directory: string, database: string, url: string;
const saved = { db: process.env.RUNPHANTOM_DB_PATH, home: process.env.HOME };
beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "rp-review-examples-")); database = path.join(directory, "workspace.db");
  closeDb(); process.env.RUNPHANTOM_DB_PATH = database; process.env.HOME = directory;
  daemon = await createServer(0);
  daemon.server.listen(0, "127.0.0.1");
  await once(daemon.server, "listening");
  url = `http://127.0.0.1:${(daemon.server.address() as AddressInfo).port}`;
  for (const { trace } of examples) {
    const response = await fetch(`${url}/v1/traces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(trace) });
    expect(response.ok).toBe(true);
  }
  // The steps arrived just now, and a run without an end counts as stopped only after a long silence.
  const { getDrizzleDb } = await import("../src/db");
  getDrizzleDb().$client.exec("UPDATE runs SET last_updated_at=last_updated_at-3600000");
});
afterAll(async () => {
  await closeLocalDaemon(daemon, database);
  if (saved.db === undefined) delete process.env.RUNPHANTOM_DB_PATH; else process.env.RUNPHANTOM_DB_PATH = saved.db;
  if (saved.home === undefined) delete process.env.HOME; else process.env.HOME = saved.home;
  rmSync(directory, { recursive: true, force: true });
});
const read = async (runId: string) => { const response = await fetch(`${url}/api/evaluations/run-reviews/${runId}`); return { status: response.status, body: await response.json() as RunReview & { error?: string } }; };

describe("example runs through the daemon", () => {
  for (const { id, kind, about, runId } of examples) test(`${kind}: ${id} (${about})`, async () => {
    const { status, body } = await read(runId);
    expect(status).toBe(200);
    expect(body.finished).toBe(true);
    expect(body.findings.filter(finding => finding.level === "problem").map(finding => finding.title)).toEqual(kind === "good" ? [] : EXPECTED[id]);
    // Every finding leads to a step, and every area says what was looked at.
    for (const finding of body.findings) { expect(finding.steps.length).toBeGreaterThan(0); expect(finding.check === null).toBe(finding.noCheck !== null); }
    for (const area of body.areas) expect(area.text.trim()).not.toBe("");
  });
});

test("an unknown run is not found, and an unexpected question is refused", async () => {
  expect(await read("missing")).toMatchObject({ status: 404, body: { error: "Run not found" } });
  expect((await read(`${examples[0].runId}?limit=1`)).status).toBe(400);
});
test("reading a review changes nothing", async () => {
  const [first, second] = [await read(examples[0].runId), await read(examples[0].runId)];
  expect(second.body).toEqual(first.body);
});
test("a page from another site cannot start a paid review", async () => {
  const response = await fetch(`${url}/api/evaluations/run-review-jobs`, { method: "POST", headers: { "content-type": "application/json", origin: "https://example.com" }, body: "{}" });
  expect(response.status).toBe(403);
});
