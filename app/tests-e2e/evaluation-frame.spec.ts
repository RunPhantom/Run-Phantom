import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";
import { createEvaluationDataset, EVALUATION_RUNS, seedEvaluationRuns, startEvaluation } from "./evaluation-fixture";

const TABS = ["Overview", "Datasets", "Experiments", "Conversations", "Live checks", "Reports"];
const tabs = (page: Page) => page.getByRole("navigation", { name: "Evaluation workspaces", exact: true });
const openCase = (page: Page) => page.getByRole("region", { name: "Experiment results", exact: true }).getByRole("table").getByRole("button", { name: "Failed Checkout result", exact: true }).click();
const title = (page: Page, name: string) => page.getByRole("heading", { level: 1, name, exact: true });

async function seed(page: Page, url: string) {
  const { request } = page.context();
  await seedEvaluationRuns(request, url);
  const revision = await createEvaluationDataset(request, url, [{ kind: "jsonPath", path: "status", equals: "paid" }], "Checkout quality");
  const approved = await startEvaluation(request, url, revision, EVALUATION_RUNS.baseline, "Approved");
  const declined = await startEvaluation(request, url, revision, EVALUATION_RUNS.rejected, "Declined");
  return { revision, dataset: revision.datasetId, caseId: revision.cases[0].id, approved: approved.id, declined: declined.id };
}

test("evaluation frame: every old link opens the page that now holds it, without adding a step to Back", async ({ page, runPhantom: { url } }) => {
  const { dataset, caseId, declined } = await seed(page, url);
  const run = EVALUATION_RUNS.baseline;
  const links: Array<[old: string, now: string, heading: string, tab: string]> = [
    [`view=evidence&anchorKind=run&anchorId=${run}`, `/reports?anchorKind=run&anchorId=${run}`, "External reports", "Reports"],
    [`view=findings&anchorKind=run&anchorId=${run}`, `/reports/findings?anchorKind=run&anchorId=${run}`, "Compare findings", "Reports"],
    [`view=scenarios&runId=${run}`, `/conversations?runId=${run}`, "Conversations", "Conversations"],
    [`runId=${run}`, `/cases/new?runId=${run}`, "Create regression case", "Datasets"],
    [`runId=${run}&datasetId=${dataset}&version=2`, `/cases/new?runId=${run}&datasetId=${dataset}&version=2`, "Create regression case", "Datasets"],
    [`section=compare&experimentId=${declined}&caseId=${caseId}`, `/compare?baseline=approved&candidate=${declined}&case=${caseId}`, "Compare experiments", "Experiments"],
    [`section=compare&datasetId=${dataset}`, `/compare?dataset=${dataset}`, "Compare experiments", "Experiments"],
    [`experimentId=${declined}&caseId=${caseId}`, `/experiments/${declined}?case=${caseId}`, "Experiment results", "Experiments"],
    [`section=analysis&datasetId=${dataset}`, `/experiments?dataset=${dataset}`, "Experiments", "Experiments"],
    [`section=experiments&datasetId=${dataset}`, `/experiments?dataset=${dataset}`, "Experiments", "Experiments"],
    [`datasetId=${dataset}&version=1&section=dataset`, `/datasets/${dataset}?version=1`, "Checkout quality", "Datasets"],
    [`datasetId=${dataset}&version=latest`, `/datasets/${dataset}?version=latest`, "Checkout quality", "Datasets"],
    ["section=overview", "?section=overview", "Evaluations", "Overview"],
    ["", "", "Evaluations", "Overview"],
  ];
  await page.goto(`${url}/costs`);
  for (const [old, now, heading, tab] of links) {
    await page.goto(`${url}/evaluations${old && "?"}${old}`);
    await expect(page, old).toHaveURL(`${url}/evaluations${now}`);
    await expect(title(page, heading), old).toBeVisible();
    await expect(tabs(page).locator('[aria-current="page"]'), old).toHaveText(tab);
    await expect(page.getByRole("alert"), old).toHaveCount(0);
  }
  await page.goto(`${url}/costs`);
  await page.goto(`${url}/evaluations?experimentId=${declined}`);
  await expect(title(page, "Experiment results")).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(`${url}/costs`);
});

test("evaluation frame: a link to something that is gone says so and offers the list", async ({ page, runPhantom: { url } }) => {
  const { dataset, declined } = await seed(page, url);
  await page.goto(`${url}/evaluations?experimentId=missing`);
  await expect(page).toHaveURL(`${url}/evaluations/experiments/missing`);
  await expect(page.getByRole("alert")).toContainText("This experiment was deleted or never existed on this machine.");
  await page.getByRole("link", { name: "See all experiments" }).click();
  await expect(page.getByRole("button", { name: "Open experiment Declined" })).toBeVisible();
  await page.goto(`${url}/evaluations?datasetId=missing&version=1`);
  await expect(page.getByRole("alert")).toContainText("unavailable or was deleted");
  await page.getByRole("link", { name: "See all datasets" }).click();
  await expect(page.getByRole("button", { name: "Open dataset Checkout quality" })).toBeVisible();
  await page.goto(`${url}/evaluations/datasets/${dataset}/cases/missing`);
  await expect(page.getByRole("alert")).toContainText("This case is not in revision 2.");
  for (const search of [`experimentId=${declined}&experimentId=other`, `datasetId=${dataset}&datasetId=other&version=1`, `datasetId=${dataset}&version=1&version=2`]) {
    await page.goto(`${url}/evaluations?${search}`);
    await expect(page.getByRole("alert")).toContainText("Invalid");
    await expect(page).toHaveURL(`${url}/evaluations?${search}`);
    await page.getByRole("button", { name: "Clear selection" }).click();
    await expect(page).toHaveURL(`${url}/evaluations`);
    await expect(page.getByRole("alert")).toHaveCount(0);
  }
});

test("evaluation frame: only finished pages are in the tabs or answer an address", async ({ page, runPhantom: { url } }) => {
  await seed(page, url);
  await page.goto(`${url}/evaluations`);
  await expect(tabs(page).getByRole("link")).toHaveText(TABS);
  for (const path of ["live/unknown"]) {
    await page.goto(`${url}/evaluations/${path}`);
    await expect(title(page, "Page not found")).toBeVisible();
  }
});

test("evaluation frame: a review note and an unfinished case both survive the tabs", async ({ page, runPhantom: { url } }) => {
  const { dataset, declined } = await seed(page, url);
  await page.goto(`${url}/evaluations/experiments/${declined}`);
  await expect(page.locator("[data-connection-status]")).toHaveAttribute("data-connection-status", "connected");
  const note = page.getByRole("textbox", { name: "Review note" });
  await openCase(page);
  await expect(page.getByRole("combobox", { name: "Review case", exact: true }).locator("option:checked")).toHaveText("Checkout result");
  await note.fill("The declined payment needs a clear reason.");
  await tabs(page).getByRole("link", { name: "Reports" }).click();
  await expect(title(page, "External reports")).toBeFocused();
  await page.goBack();
  await expect(note).toHaveValue("The declined payment needs a clear reason.");

  await page.goto(`${url}/evaluations/cases/new?datasetId=${dataset}`);
  const name = page.getByRole("textbox", { name: "Case name", exact: true });
  await name.fill("Refund after a second charge");
  for (const tab of TABS) {
    await tabs(page).getByRole("link", { name: tab, exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
    await expect(name).toHaveValue("Refund after a second charge");
  }
});

test("evaluation frame: clearing drops a note that is out of sight and stays on the tab", async ({ page, request, runPhantom: { url } }) => {
  const { declined } = await seed(page, url);
  const paths = [["experiments", "experiments"], [`experiments/${declined}`, "experiments"], ["compare?dataset=x", "compare"], ["live", "live"], ["datasets/import", "datasets/import"]];
  for (const [path, kept] of paths) {
    await page.goto(`${url}/evaluations/${path}`);
    await expect(page.locator("[data-connection-status]")).toHaveAttribute("data-connection-status", "connected");
    expect((await request.post(`${url}/api/clear`)).ok()).toBe(true);
    await expect(page).toHaveURL(`${url}/evaluations/${kept}`);
  }
  const next = await seed(page, url);
  await page.goto(`${url}/evaluations/experiments/${next.declined}`);
  await openCase(page);
  await expect(page.getByRole("combobox", { name: "Review case", exact: true }).locator("option:checked")).toHaveText("Checkout result");
  await page.getByRole("textbox", { name: "Review note" }).fill("Private note");
  await tabs(page).getByRole("link", { name: "Live checks" }).click();
  await page.getByText("Watch a dataset", { exact: true }).click();
  await expect(page.getByRole("region", { name: "Watched dataset" })).toBeVisible();
  await expect(page.locator("[data-connection-status]")).toHaveAttribute("data-connection-status", "connected");
  expect((await request.post(`${url}/api/clear`)).ok()).toBe(true);
  await expect(page.getByRole("region", { name: "Watched dataset" })).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: "Live checks" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("alert")).toContainText("This experiment was deleted");
  await expect(page.locator("body")).not.toContainText("Private note");
});

for (const width of [1440, 390, 320]) {
  test(`evaluation frame: every page fits and moves focus by keyboard at ${width} px`, async ({ page, runPhantom: { url } }, info) => {
    const { dataset, caseId, approved, declined } = await seed(page, url);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${url}/evaluations`);
    const headings: Record<string, string> = { Overview: "Evaluations", Reports: "External reports" };
    for (const tab of [...TABS.slice(1), "Overview"]) {
      const link = tabs(page).getByRole("link", { name: tab, exact: true });
      await link.focus();
      await page.keyboard.press("Enter");
      await expect(title(page, headings[tab] ?? tab)).toBeFocused();
      await expect(link).toHaveAttribute("aria-current", "page");
      await expect(link).toBeInViewport({ ratio: 1 });
      expect(await link.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    }
    const pages: Record<string, string> = {
      overview: "", datasets: "/datasets", import: "/datasets/import", dataset: `/datasets/${dataset}?version=latest`,
      case: `/datasets/${dataset}/cases/${caseId}`, "new-case": `/cases/new?runId=${EVALUATION_RUNS.repaired}`,
      experiments: "/experiments", experiment: `/experiments/${declined}`, repeats: `/experiments/repeats?ids=${approved},${declined}`,
      compare: `/compare?baseline=${approved}&candidate=${declined}`, conversations: "/conversations", live: "/live",
      reports: "/reports", findings: "/reports/findings",
    };
    for (const theme of ["light", "dark"]) {
      await page.evaluate(value => localStorage.setItem("runphantom:theme", value), theme);
      for (const [name, path] of Object.entries(pages)) {
        await page.goto(`${url}/evaluations${path}`);
        expect(await page.locator("html").getAttribute("data-theme")).toBe(theme === "dark" ? "dark" : null);
        await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
        await page.waitForLoadState("networkidle").catch(() => {});
        const layout = await page.locator("[data-workspace-route]").evaluate(element => ({
          page: document.documentElement.scrollWidth - window.innerWidth, content: element.scrollWidth - element.clientWidth,
          clipped: [...element.querySelectorAll<HTMLElement>("h1, h2, h3, button, a, label")].filter(item => item.offsetParent && !item.closest(".evaluation-navigation, .evaluation-table-scroll, [class*='overflow'], .trial-matrix-scroll, [aria-hidden=true], .sr-only")
            && item.getBoundingClientRect().right > window.innerWidth + 1).map(item => item.textContent),
        }));
        expect.soft(layout, `${name} ${theme}`).toEqual({ page: 0, content: 0, clipped: [] });
        if (width !== 320) await page.screenshot({ path: info.outputPath(`${name}-${width}-${theme}.png`), animations: "disabled" });
      }
      await page.goto(`${url}/evaluations/experiments/${declined}?case=${caseId}`);
      const article = page.getByRole("article", { name: "Checkout result: fail" });
      await expect(article.getByRole("region", { name: "Human review" })).toBeVisible();
      const opened = await article.evaluate(element => ({
        page: document.documentElement.scrollWidth - window.innerWidth, content: element.scrollWidth - element.clientWidth,
        clipped: [...element.querySelectorAll<HTMLElement>("h3, h4, button, a, label")].filter(item => item.offsetParent && !item.closest("[class*='overflow'], [aria-hidden=true], .sr-only")
          && item.getBoundingClientRect().right > window.innerWidth + 1).map(item => item.textContent),
      }));
      expect.soft(opened, `open case ${theme}`).toEqual({ page: 0, content: 0, clipped: [] });
    }
  });
}
