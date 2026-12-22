import { test, expect } from "./fixtures";

// Chromium reported these complete responses as net::ERR_ABORTED while the client
// drained them through a stream reader. A list this large hits that on nearly every
// load; a short one does so only sometimes, which failed unrelated specs at random.
test("a review queue list that arrives in full is never reported as an aborted request", async ({ page, request, runPhantom: { url } }) => {
  const choices = Array.from({ length: 16 }, (_, index) => `${index}`.padEnd(300, "x"));
  for (let index = 0; index < 60; index++) {
    const created = await request.post(`${url}/api/review-queues`, { data: {
      name: `Audit ${index}`,
      schema: { fields: [{ key: "verdict", label: "Verdict", type: "enum", required: true, mapping: { kind: "jsonPath", path: "" }, choices }] },
    } });
    expect(created.status(), await created.text()).toBe(201);
  }
  const isList = (target: string) => new URL(target).pathname === "/api/review-queues";
  const outcomes: string[] = [];
  page.on("requestfinished", finished => { if (isList(finished.url())) outcomes.push("finished"); });
  page.on("requestfailed", failed => { if (isList(failed.url())) outcomes.push(failed.failure()?.errorText ?? "failed"); });
  for (let load = 1; load <= 5; load++) {
    const seen = outcomes.length;
    await page.goto(`${url}/review-queues`);
    await expect(page.getByText("Audit 59", { exact: true }).first()).toBeAttached();
    await expect.poll(() => outcomes.length).toBeGreaterThan(seen);
    await page.waitForLoadState("networkidle");
  }
  expect(outcomes.filter(outcome => outcome !== "finished")).toEqual([]);
});
