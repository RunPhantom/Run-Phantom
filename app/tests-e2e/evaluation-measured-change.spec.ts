import { test, expect } from "./fixtures";
import { captureRun, createDataset, gradeRuns, noSidewaysScroll } from "./evaluation-w3-c-fixture";

const names = ["Refund", "Track", "Address", "Cancel", "Invoice", "Password"];

test("a candidate that passes everything but is slower says so beside the gate", async ({ page, request, runPhantom: { url } }) => {
  const dataset = await createDataset(request, url, "Support agent", names.map(name => ({ name, input: `${name}, please.`, rules: [{ kind: "output" as const, operation: "contains" as const, value: "Friday" }] })));
  const capture = async (ms: (index: number) => number, tokens: number) => { const ids: string[] = []; for (const [index, name] of names.entries()) ids.push(await captureRun(request, url, { input: `${name}, please.`, reply: "It arrives on Friday.", tools: [], ms: ms(index), tokens })); return ids; };
  const before = await gradeRuns(request, url, dataset, await capture(() => 1500, 1000), "support-agent 1.2");
  const after = await gradeRuns(request, url, dataset, await capture(index => index === 3 ? 9000 : 3000, 1000), "support-agent 1.3");
  for (const [theme, width] of [["light", 1440], ["dark", 1440], ["light", 390], ["dark", 390]] as const) {
    const tab = await page.context().newPage();
    await tab.addInitScript(choice => localStorage.setItem("runphantom:theme", choice), theme);
    await tab.setViewportSize({ width, height: 900 });
    await tab.goto(`${url}/evaluations/compare?baseline=${before.id}&candidate=${after.id}`);
    await expect(tab.getByRole("region", { name: "Release gate" })).toContainText("All 6 cases passed and no result got worse.");
    const panel = tab.getByRole("region", { name: "Time, tokens and cost" });
    await expect(panel).toContainText("1.5 s → 4 s (+167%)");
    await expect(panel).toContainText("Higher in all 6 measured cases. For the 6 cases that changed, a split this uneven is unlikely to be chance (3.1%).");
    await expect(panel).toContainText("1,000 → 1,000The same in all 6 measured cases.");
    await expect(panel).toContainText("6 cases lack a number on one side or for one of the runs.");
    expect(await tab.evaluate(noSidewaysScroll)).toBe(true);
    await panel.getByRole("button", { name: "Cancel, largest rise in time" }).press("Enter");
    await expect(tab.getByRole("group", { name: "Case evidence" })).toContainText("Time +7,500 ms");
    if (theme === "light" && width === 1440) {
      await tab.getByRole("region", { name: "Release gate" }).getByText("Details", { exact: true }).click();
      await tab.getByLabel("Most extra time per case (ms)").fill("1000");
      await expect(tab.getByRole("region", { name: "Release gate" })).toContainText("Blocked");
      await expect(panel).toContainText("change the gate only through a limit you set under Details");
    }
    await tab.close();
  }
  const again = await gradeRuns(request, url, dataset, after.results.map(item => item.runId), "The same runs again");
  await page.goto(`${url}/evaluations/compare?baseline=${after.id}&candidate=${again.id}`);
  await expect(page.getByRole("region", { name: "Time, tokens and cost" })).toContainText("6 cases use the same run on both sides, so nothing can be measured there.");
});
