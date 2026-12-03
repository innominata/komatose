/** Prepare › More › Normalize page widths: counts, choice, preview, apply and undo. */
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { chromium, expect } from "@playwright/test";

const base = process.env.SCAN_TEST_BASEURL || "http://127.0.0.1:5188";
const executable = process.env.SCAN_TEST_CHROMIUM || chromium.executablePath();
if (!existsSync(executable)) throw new Error(`No Chromium at ${executable}; set SCAN_TEST_CHROMIUM`);
const browser = await chromium.launch({ executablePath: executable, headless: true });
const context = await browser.newContext({ viewport: { width: 1400, height: 950 } });
await context.addCookies([{ name: "scan_session", value: "fixture-local-session", domain: "127.0.0.1", path: "/" }]);
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("dialog", (d) => d.accept());
const api = `${base}/api/episodes/fixture-episode`;
const state = async () => (await context.request.get(`${api}/workflow`)).json();

try {
  // Make one page twice as wide as the others, as an upscaled source page would be.
  const before = (await state()).images;
  const odd = before[0];
  const resized = await context.request.post(`${api}/pages`, {
    data: { op: "resize", imageId: odd.id, width: odd.width * 2, height: odd.height * 2 },
  });
  expect(resized.ok()).toBe(true);
  const keep = before[1].width;
  expect(keep).toBe(odd.width);

  await page.goto(`${base}/series/fixture-series/episodes/fixture-episode`);
  await page.waitForFunction(() => document.body.dataset.studioReady === "1");
  await page.getByRole("navigation", { name: "Chapter workflow" }).getByRole("button", { name: "Prepare", exact: true }).click();
  await page.locator('[data-find="more-prepare"]').click();
  await page.locator('[data-find="normalize-widths"]').click();
  const dialog = page.locator('[data-find="normalize-widths-dialog"]');
  await expect(dialog).toBeVisible();

  // Each width with its page count; the most common is chosen (the narrower on a tie).
  const options = dialog.locator('[data-find="normalize-widths-options"] label');
  await expect(options).toHaveCount(2);
  await expect(options.filter({ hasText: `${odd.width * 2} px` })).toContainText("1 page");
  await expect(options.filter({ hasText: `${keep} px` })).toContainText(`${before.length - 1} page${before.length === 2 ? "" : "s"}`);
  await expect(dialog.getByRole("radio", { name: new RegExp(`^${keep} px`) })).toBeChecked();
  await expect(dialog.locator('[data-find="normalize-widths-summary"]')).toContainText(`1 page will be scaled to ${keep} px wide`);

  // The preview draws the resized page at the same width as the kept ones.
  const preview = dialog.locator('[data-find="normalize-widths-preview"] img');
  await expect(preview).toHaveCount(before.length);
  const widths = await preview.evaluateAll((imgs) => imgs.map((img) => img.getBoundingClientRect().width));
  expect(new Set(widths.map(Math.round)).size).toBe(1);
  await expect(dialog.locator("figure.resized")).toHaveCount(1);
  await expect(dialog.locator("figure.resized figcaption")).toContainText(`${odd.width * 2} × ${odd.height * 2} → ${keep} × ${odd.height}`);
  // Showing current sizes draws it twice as wide.
  await dialog.getByLabel("Show current sizes").check();
  const shown = await dialog.locator("figure.resized img").evaluate((img) => img.getBoundingClientRect().width);
  expect(Math.round(shown)).toBe(Math.round(widths[0] * 2));
  await dialog.getByLabel("Show current sizes").uncheck();
  await mkdir("/tmp/scan-acceptance", { recursive: true });
  await page.screenshot({ path: "/tmp/scan-acceptance/normalize-widths.png" });

  // Choosing the other width flips which pages change.
  await dialog.getByRole("radio", { name: new RegExp(`^${odd.width * 2} px`) }).check();
  await expect(dialog.locator("figure.resized")).toHaveCount(before.length - 1);
  await dialog.getByRole("radio", { name: new RegExp(`^${keep} px`) }).check();

  await dialog.locator('[data-find="normalize-widths-apply"]').click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await state()).images.map((img) => img.width)).toEqual(before.map(() => keep));
  expect((await state()).images.map((img) => img.height)).toEqual(before.map((img) => img.height));

  // One undo puts the wide page back.
  await page.locator('[data-find="more-prepare"]').click();
  await expect(page.locator('[data-find="prepare-undo"]')).toContainText(`Normalize page widths to ${keep} px`);
  await page.locator('[data-find="prepare-undo"]').click();
  await expect.poll(async () => (await state()).images[0].width).toBe(odd.width * 2);
  expect(errors).toEqual([]);
  console.log("Browser normalize widths passed: width counts, default choice, scaled preview, before toggle, apply, and one-step undo.");
} finally {
  await browser.close();
}
