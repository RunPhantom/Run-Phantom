import { test, expect } from "@playwright/test";
import path from "node:path";
import fs from "node:fs";
const route="/tests-e2e/dataset-execution-component.html";
async function enable(page:import("@playwright/test").Page){await page.getByLabel("Enable explicit execution for this dataset").check();await page.getByLabel("Registered execution endpoint").selectOption("Controlled local endpoint");}
async function start(page:import("@playwright/test").Page){await enable(page);await page.getByLabel("I allow new endpoint and tool side effects for every case.").check();await page.getByRole("button",{name:"Run frozen revision 2"}).click();await expect(page.getByRole("status")).toContainText("Execution running");}
test("default inspection causes zero processing; explicit retries need separate consent; complete population and cancellation remain visible",async({page})=>{
 await page.goto(route);await expect(page.locator("html")).toHaveAttribute("data-fixture-calls","0");await expect(page.getByRole("button",{name:"Run frozen revision 2"})).toHaveCount(0);
 await enable(page);await expect(page.locator("html")).toHaveAttribute("data-fixture-calls","1");await expect(page.getByRole("button",{name:"Run frozen revision 2"})).toBeDisabled();
 await page.getByLabel("Maximum attempts per case").selectOption("2");await page.getByLabel("I allow new endpoint and tool side effects for every case.").check();await expect(page.getByRole("button",{name:"Run frozen revision 2"})).toBeDisabled();
 await page.getByLabel("I allow repeated side effects when an attempt fails or times out.").check();await page.getByRole("button",{name:"Run frozen revision 2"}).click();
 const results=page.getByLabel("Dataset execution results");await expect(results.getByText(/Attempt identity:/)).toHaveCount(6);await expect(results.locator("li .evaluation-outcome")).toHaveText(["Waiting","Waiting","Waiting"]);
 await page.getByRole("button",{name:"Cancel remaining work"}).click();await expect(page.getByRole("status")).toContainText("Execution cancelled");await expect(results.getByText(/Attempt [12]: Cancelled/)).toHaveCount(6);await expect(results.getByText("Actual cost: Unavailable")).toHaveCount(6);await results.getByText("Frozen case input",{exact:true}).first().click();await expect(results.locator("pre").first()).toHaveText("<img src=x onerror=alert(1)> ${literal}");await expect(results.locator("img,script")).toHaveCount(0);
});
test("native-disabled capability cannot enable execution",async({page})=>{await page.goto(route+"?disabled=1");await page.getByLabel("Enable explicit execution for this dataset").check();await expect(page.getByText("Dataset execution is disabled in this daemon.",{exact:false})).toBeVisible();await expect(page.getByRole("button",{name:"Run frozen revision 2"})).toHaveCount(0);await expect(page.locator("html")).toHaveAttribute("data-fixture-calls","1");});
test("six widths preserve current theme and transport success keeps grading inconclusive",async({page})=>{
 await page.goto(route);await page.evaluate(()=>document.fonts.ready);expect(await page.evaluate(()=>document.fonts.check('12px "Inter Variable"'))).toBe(true);expect(await page.evaluate(()=>document.fonts.check('20px "Syne"'))).toBe(true);await start(page);await page.getByRole("button",{name:"Refresh execution"}).click();await expect(page.getByRole("status")).toContainText("Execution completed");await expect(page.getByText(/Attempt 1: Response received/)).toHaveCount(3);await expect(page.locator("li .evaluation-outcome")).toHaveText(["Could not check","Could not check","Could not check"]);
 for(const width of [320,390,768,1024,1440,1920]){await page.setViewportSize({width,height:900});await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);const colors=await page.evaluate(()=>{const s=getComputedStyle(document.documentElement);return {accent:s.getPropertyValue("--rp-accent").trim(),canvas:s.getPropertyValue("--rp-canvas").trim(),fonts:s.getPropertyValue("--font-display").trim()};});expect(colors.accent.toUpperCase()).toBe("#0021CC");expect(colors.canvas.toUpperCase()).toBe("#F9FAFC");expect(colors.fonts).toContain("Syne");if([320,390,1440].includes(width)&&process.env.F46_SAFE_SCREENS)await page.screenshot({path:path.join(process.env.F46_SAFE_SCREENS,`component-${width}.png`)});}
 await page.setViewportSize({width:1440,height:900});await page.evaluate(()=>{document.documentElement.style.zoom="2";});if(process.env.F46_GEOMETRY){const data=await page.evaluate(()=>({innerWidth,devicePixelRatio,scrollWidth:document.documentElement.scrollWidth,html:document.documentElement.getBoundingClientRect().toJSON(),body:document.body.getBoundingClientRect().toJSON(),main:document.querySelector("main")?.getBoundingClientRect().toJSON(),section:document.querySelector("section")?.getBoundingClientRect().toJSON()}));fs.writeFileSync(process.env.F46_GEOMETRY,JSON.stringify(data,null,2));}await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);if(process.env.F46_SAFE_SCREENS)await page.screenshot({path:path.join(process.env.F46_SAFE_SCREENS,"component-css-200.png")});
});

const useCaptures = (page: import("@playwright/test").Page) => page.getByRole("button", { name: "Use captures in experiment" });

for (const scenario of ["missing", "duplicate", "partial", "conflicting", "source", "no-callback"]) {
  test(`a ${scenario} capture scenario cannot propose an experiment`, async ({ page }) => {
    await page.goto(`${route}?captures=${scenario}`);
    await start(page);
    await page.getByRole("button", { name: "Refresh execution" }).click();
    await expect(page.getByRole("status")).toContainText("Execution completed");
    await expect(useCaptures(page)).toHaveCount(0);
    await expect(page.locator("html")).not.toHaveAttribute("data-fixture-proposals");
  });
}

test("a mismatched request hash cannot offer captures on this revision", async ({ page }) => {
  await page.goto(`${route}?captures=wrong-revision`);
  await start(page);
  await page.getByRole("button", { name: "Refresh execution" }).click();
  await expect(page.getByRole("alert")).toContainText("different revision");
  await expect(useCaptures(page)).toHaveCount(0);
});

test("captures that change before the final read do not open a draft", async ({ page }) => {
  await page.goto(`${route}?captures=changed`);
  await start(page);
  await useCaptures(page).click();
  await expect(page.getByRole("alert")).toContainText("captures changed");
  await expect(page.locator("html")).not.toHaveAttribute("data-fixture-proposals");
});

test("a complete set proposes exactly one ordered draft and never starts grading", async ({ page }) => {
  await page.goto(`${route}?captures=complete`);
  await start(page);
  await expect(useCaptures(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Refresh execution" }).click();
  await expect(useCaptures(page)).toBeEnabled();
  await expect(useCaptures(page)).toHaveAccessibleDescription("Review each candidate before you start the experiment.");
  const prior = page.url();
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 920 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (process.env.F46_SAFE_SCREENS) await page.screenshot({ path: path.join(process.env.F46_SAFE_SCREENS, `handoff-${width}.png`) });
  }
  await useCaptures(page).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-fixture-proposals", JSON.stringify([{
    datasetId: "fixture", version: 2, datasetHash: "a".repeat(64),
    assignments: [0, 1, 2].map(index => ({ caseId: `case-${index}`, runId: `captured-${index}` })),
  }]));
  await expect(useCaptures(page)).toBeFocused();
  await expect(page.locator("html")).toHaveAttribute("data-fixture-starts", "1");
  expect(page.url()).toBe(prior);
});

test("a full profile explains the limit before asking for consent to run", async ({ page }) => {
  const run = page.getByRole("button", { name: "Run frozen revision 2" });
  await page.goto(route + "?retained=attempts");
  await enable(page);
  await page.getByLabel("I allow new endpoint and tool side effects for every case.").check();
  await expect(run).toBeEnabled();
  await page.getByLabel("Maximum attempts per case").selectOption("2");
  await expect(run).toBeDisabled();
  await expect(run).toHaveAccessibleDescription(/Only 5 more attempts can be saved\. Allow fewer attempts or delete/);

  await page.goto(route + "?retained=executions");
  await enable(page);
  await expect(run).toBeDisabled();
  await expect(run).toHaveAccessibleDescription(/already keeps 200 saved executions/);
  await expect(page.locator("html")).not.toHaveAttribute("data-fixture-starts");
});
