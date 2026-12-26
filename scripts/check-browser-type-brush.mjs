/** Run with node scripts/test-browser.mjs scripts/check-browser-type-brush.mjs */
import { chromium, expect } from "@playwright/test";
const base = process.env.SCAN_TEST_BASEURL;
if (!base) throw new Error("Use the isolated browser fixture runner");
const browser = await chromium.launch({ executablePath: process.env.SCAN_TEST_CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  await page.context().addCookies([{ name: "scan_session", value: "fixture-local-session", url: base }]);
  await page.goto(base + "/series/fixture-series/episodes/fixture-episode?step=Review");
  const brush = page.getByRole("button", { name: "Region type brush", exact: true });
  const choice = page.getByLabel("Region type to paint");
  const region = n => page.getByRole("button", { name: new RegExp("^Region " + n + ",") });
  await brush.click({timeout:15000});
  await choice.selectOption({ label: "SFX" });
  await region(1).click();
  await region(2).press("Enter");
  await expect(brush).toHaveAttribute("aria-pressed","true");
  await expect(choice).toHaveValue("::");
  await page.keyboard.press("Escape");
  await expect(choice).toBeHidden();
  await expect.poll(async () => {
    const state = await (await page.request.get(base + "/api/episodes/fixture-episode/workflow")).json();
    return state.lines.filter(l => l.imageId === "fixture-page-0" && l.lineType === "::").length;
  }).toBe(2);
  await page.reload();
  for (const i of [1,2]) await expect(region(i)).toHaveAccessibleName(/SFX/);
  await brush.click();
  await page.getByRole("button",{name:"Done painting"}).click();
  await expect(brush).toHaveAttribute("aria-pressed","false");
  console.log("Region type brush saved both changes and exited with Escape and Done.");
} finally { await browser.close(); }
