import { expect, test } from "./fixtures";

const PAGES = ["/", "/runs", "/search", "/saved", "/evaluations", "/evaluations/datasets", "/evaluations/experiments", "/evaluations/live", "/evaluations/reports", "/review-queues", "/prompts", "/playground", "/verification", "/costs", "/settings"];

test("every page has one main area, one main heading, and no frame around it after loading", async ({ page, runPhantom: { url } }) => {
  test.setTimeout(90_000);
  for (const path of PAGES) {
    await page.goto(url + path);
    const heading = page.locator("h1");
    await expect(heading, path).toHaveCount(1);
    await expect(page.getByRole("main"), path).toHaveCount(1);
    await expect.poll(() => heading.evaluate(element => { (element as HTMLElement).focus(); return getComputedStyle(element).outlineStyle; }), { message: path }).toBe("none");
  }
});
