import { existsSync, readdirSync, readFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';

/** Character baseline patterns persist selected glyph shifts and can be cleared. */
const base = process.env.SCAN_TEST_BASEURL;
if (!base) throw new Error('Run through scripts/test-browser.mjs for an isolated fixture');
let executablePath = process.env.SCAN_TEST_CHROMIUM || chromium.executablePath();
if (!existsSync(executablePath)) {
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), '.cache/ms-playwright');
  executablePath = readdirSync(cache).filter(n => /^chromium-\d+$/.test(n))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map(n => join(cache, n, 'chrome-linux64/chrome')).find(existsSync) || executablePath;
}
const shots = '/tmp/scan-acceptance';
mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({ executablePath, headless: true });
const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
await context.addCookies([{ name: 'scan_session', value: 'fixture-local-session', domain: '127.0.0.1', path: '/' }]);
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(e.message));
const url = `${base}/api/episodes/fixture-episode/workflow`;
const state = async () => (await context.request.get(url)).json();
async function operation(data) {
  const response = await context.request.post(url, { data });
  const result = await response.json();
  expect(response.ok(), JSON.stringify(result)).toBeTruthy();
  return result;
}
try {
  const upload = await context.request.post(url, { multipart: {
    font: { name: 'FreeSans.ttf', mimeType: 'font/ttf', buffer: readFileSync('/usr/share/fonts/gnu-free/FreeSans.ttf') },
  } });
  expect(upload.ok()).toBeTruthy();
  const initial = await state();
  const fontId = initial.fonts.find(f => f.familyName === 'FreeSans').id;
  const id = 'fixture-line-0-0';
  await operation({ action: 'region', id, expectedRevision: initial.regions[id].revision, data: { style: { fontId, size: 28 } } });
  await operation({ action: 'prepare', imageId: 'fixture-page-0' });
  await page.goto(`${base}/series/fixture-series/episodes/fixture-episode`);
  await page.locator('.pages > button').first().click();
  await page.getByRole('navigation', { name: 'Chapter workflow' }).getByRole('button', { name: 'Typeset', exact: true }).click();
  await page.getByRole('button', { name: /^Region 1(,.*)?$/ }).click();
  await page.getByRole('tab', { name: 'Style', exact: true }).click();
  const area = page.getByRole('textbox', { name: 'Select characters to style' });
  const apply = page.getByRole('button', { name: 'Apply baseline pattern', exact: true });
  await expect(apply).toBeDisabled();
  await area.evaluate(el => { el.focus(); el.setSelectionRange(0, el.value.length); el.dispatchEvent(new Event('select', { bubbles: true })); });
  await page.getByLabel('Baseline pattern', { exact: true }).selectOption('alternating');
  await page.getByRole('spinbutton', { name: 'Baseline strength (%)', exact: true }).fill('25');
  await apply.click();
  const region = async () => (await state()).regions[id].data;
  const count = (await area.inputValue()).replace(/\s/g, '').length;
  await expect.poll(async () => (await region()).charRuns?.map(r => r.style.baselineShift)).toEqual(Array.from({ length: count }, (_, i) => i % 2 === 0 ? 7 : -7));
  await page.getByRole('button', { name: 'Auto-fit', exact: true }).click();
  await expect.poll(async () => !!(await region()).layout?.charStyles?.some(s => s.baselineShift)).toBe(true);
  await page.getByLabel('Baseline pattern', { exact: true }).selectOption('random');
  await apply.click();
  await expect.poll(async () => {
    const runs = (await region()).charRuns;
    return runs?.length > 0 && runs.every(r => Math.abs(r.style.baselineShift) <= 7) && runs.some(r => Math.abs(r.style.baselineShift) !== 7);
  }).toBe(true);
  await page.screenshot({ path: `${shots}/character-baseline.png` });
  await page.getByRole('button', { name: 'Clear baseline shifts', exact: true }).click();
  await expect.poll(async () => (await region()).charRuns ?? []).toEqual([]);
  expect(errors).toEqual([]);
  console.log('Character baseline patterns: ok');
} finally {
  await browser.close();
}
