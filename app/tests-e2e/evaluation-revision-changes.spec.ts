import { test, expect } from "./fixtures";
import { call, createDataset, editDataset, noSidewaysScroll } from "./evaluation-w3-c-fixture";
import type { DatasetRevision } from "../../src/evaluations/protocol";

const says = (value: string) => ({ kind: "output" as const, operation: "contains" as const, value });

test("an older revision shows what happened since, and cases come back without losing later work", async ({ page, request, runPhantom: { url } }) => {
  const first = await createDataset(request, url, "Support agent", ["Refund", "Track", "Cancel"].map(name => ({ name, input: `${name} my order`, rules: [says("Friday")] })));
  const third = await editDataset(request, url, first, cases => [{ ...cases[0], input: "Refund my last order", rules: [says("Monday")] }, cases[1], { name: "Invoice", input: "Find it", rules: [says("PDF")] }]);
  const latest = () => call<DatasetRevision>(request, url, `/datasets/${first.datasetId}`), names = async () => (await latest()).cases.map(item => item.name);
  const changes = page.getByRole("region", { name: "Revision changes" }), notice = page.locator(".evaluation-page [role=status]");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${url}/evaluations/datasets/${first.datasetId}`);
  await changes.getByText("What changed in revision 3").press("Enter");
  await expect(changes).toContainText("1 added, 1 deleted, 1 changed, 1 unchanged.");
  await expect(changes.getByRole("button")).toHaveCount(0);
  await changes.getByText("Input, Checks").press("Enter");
  await expect(changes).toContainText("Removed: Response contains “Friday”"); await expect(changes).toContainText("Added: Response contains “Monday”");
  await expect(changes.getByRole("group", { name: "Changed text" })).toContainText("Added: last");
  expect(await page.evaluate(noSidewaysScroll)).toBe(true);

  await page.goto(`${url}/evaluations/datasets/${first.datasetId}?version=2`);
  await changes.getByRole("button", { name: "Bring back: Cancel" }).press("Enter");
  await expect(notice.filter({ hasText: "Brought back Cancel. Saved as revision 4." })).toBeVisible();
  expect(await names()).toEqual(["Refund", "Track", "Invoice", "Cancel"]);
  expect((await latest()).cases[0].input).toBe("Refund my last order");

  await page.goto(`${url}/evaluations/datasets/${first.datasetId}?version=2`);
  await changes.getByRole("button", { name: "Undo changes: Refund" }).click();
  await expect(notice.filter({ hasText: "Refund is as it was in revision 2. Saved as revision 5." })).toBeVisible();
  expect((await latest()).cases[0]).toEqual(first.cases[0]);

  await page.goto(`${url}/evaluations/datasets/${first.datasetId}?version=3`);
  await changes.getByRole("button", { name: "Use revision 3 again" }).press("Enter");
  const dialog = page.getByRole("alertdialog", { name: "Use revision 3 again?" });
  await expect(dialog).toContainText("1 case added since will not be in it.");
  await page.keyboard.press("Escape"); await expect(changes.getByRole("button", { name: "Use revision 3 again" })).toBeFocused();
  // Someone else saves while the question is open. Nothing may be overwritten.
  await changes.getByRole("button", { name: "Use revision 3 again" }).click();
  await editDataset(request, url, await latest(), cases => cases.slice(0, 1));
  await dialog.getByRole("button", { name: "Save as revision 6" }).click();
  await expect(dialog.getByRole("alert")).toContainText("saved elsewhere, so nothing was restored");
  await expect(dialog.getByRole("button", { name: "Save as revision 7" })).toBeVisible();
  expect((await latest()).version).toBe(6);
  await page.keyboard.press("Escape");
  await changes.getByRole("button", { name: "Use revision 3 again" }).click();
  await dialog.getByRole("button", { name: "Save as revision 7" }).click();
  await expect(notice.filter({ hasText: "Revision 3 is the latest again. Saved as revision 7." })).toBeVisible();
  expect((await latest()).hash).toBe(third.hash);

  // The same for one case: the message stays, takes the focus, and the list is up to date.
  await page.goto(`${url}/evaluations/datasets/${first.datasetId}?version=6`);
  await expect(changes.getByRole("heading", { name: "From revision 6 to the latest, revision 7" })).toBeVisible();
  await editDataset(request, url, await latest(), cases => cases.map(item => ({ ...item, tags: ["later"] })));
  await changes.getByRole("button", { name: "Undo changes: Refund" }).press("Enter");
  await expect(changes.getByRole("alert")).toContainText("saved elsewhere, so nothing was restored");
  await expect(changes.getByRole("alert")).toBeFocused();
  await expect(changes.getByRole("heading", { name: "From revision 6 to the latest, revision 8" })).toBeVisible();
  await expect(changes.getByRole("alert")).toBeVisible();
});

test("a key alone offers no way back, and long texts are compared only when opened", async ({ page, request, runPhantom: { url } }) => {
  const text = (count: number) => Array.from({ length: count }, (_, index) => `w${index % 900}`).join(" ");
  const first = await createDataset(request, url, "Long", Array.from({ length: 50 }, (_, index) => ({ name: `Case ${index}`, input: `${text(3000)} ${index}`, rules: [says("a")] })));
  await call(request, url, `/datasets/${first.datasetId}/adopt-keys`, { key: "long", expectedVersion: 2 });
  const changes = page.getByRole("region", { name: "Revision changes" });
  await page.goto(`${url}/evaluations/datasets/${first.datasetId}?version=2`);
  await expect(changes).toContainText("50 changed, 0 unchanged.");
  await expect(changes.getByRole("button")).toHaveCount(0);
  await editDataset(request, url, await call<DatasetRevision>(request, url, `/datasets/${first.datasetId}`), cases => cases.map(item => ({ ...item, input: `${item.input} more` })));
  await page.goto(`${url}/evaluations/datasets/${first.datasetId}?version=3`);
  await expect(changes.getByRole("button", { name: "Undo changes: Case 0" })).toBeVisible();
  await expect(changes.getByRole("group", { name: "Changed text" })).toHaveCount(0);
  await changes.locator("li details > summary").first().press("Enter");
  const changed = changes.getByRole("group", { name: "Changed text" });
  await expect(changes).toContainText("Shown as a whole, the old text first");
  expect(await changed.evaluate(element => element.clientHeight)).toBeLessThanOrEqual(200);
});
