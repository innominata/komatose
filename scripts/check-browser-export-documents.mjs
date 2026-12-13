/** Run with scripts/test-browser.mjs; uses only the isolated fixture series. */
import { chromium, expect } from '@playwright/test';
import assert from 'node:assert/strict';
const base = process.env.SCAN_TEST_BASEURL;
assert.ok(base, 'Run through scripts/test-browser.mjs');
const browser = await chromium.launch({ headless: true, executablePath: process.env.SCAN_TEST_CHROMIUM || '/usr/bin/chromium' });
try {
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 } });
  await context.addCookies([{ name: 'scan_session', value: 'fixture-local-session', domain: '127.0.0.1', path: '/' }]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${base}/series/fixture-series/episodes/fixture-episode`);
  await page.locator('aside.pages').getByRole('button', { name: 'Open page 1', exact: true }).click();
  await expect(async () => {
    await page.getByRole('navigation', { name: 'Chapter workflow' }).getByRole('button', { name: 'Export', exact: true }).click();
    await expect(page.getByRole('tab', { name: 'Script', exact: true })).toBeVisible();
  }).toPass({ timeout: 20000 });
  await page.getByRole('tab', { name: 'Script', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Scripts and metadata' });
  await expect(panel.getByRole('combobox', { name: 'File', exact: true })).toBeEnabled();
  await panel.getByRole('combobox', { name: 'File', exact: true }).selectOption('typeset-script.txt');
  await expect(panel.getByRole('alert')).toContainText('No completed chapters');
  await expect(panel.getByLabel('Include scene notes')).toBeDisabled();
  await expect(panel.locator('details')).toHaveCount(0);
  const marked = await context.request.post(`${base}/api/episodes/fixture-episode/workflow`, { data: { action: 'mark-all-complete' } });
  assert.equal(marked.status(), 200, await marked.text());
  await panel.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(panel.getByLabel('Metadata file contents')).toHaveValue(/Chapter .+ Page 1\nKorean\tTypeset English\n/);
  const text = await panel.getByLabel('Metadata file contents').inputValue();
  assert.ok(text.split('\n').some(row => row.includes('\t') && row !== 'Korean\tTypeset English'));
  await expect(panel.getByRole('alert')).toHaveCount(0);
  const pending = page.waitForEvent('download');
  await panel.getByRole('button', { name: 'Download file', exact: true }).click();
  const download = await pending;
  assert.equal(download.suggestedFilename(), 'typeset-script.txt');
  const { readFile } = await import('node:fs/promises');
  assert.equal(await readFile(await download.path(), 'utf8'), text);
  await panel.getByRole('combobox', { name: 'File', exact: true }).selectOption('bilingual.txt');
  await expect(panel.locator('details')).toHaveCount(1);
  await expect(panel.getByLabel('Include scene notes')).toBeEnabled();
  assert.deepEqual(errors, []);
  console.log('Export script: empty state, completed chapter rows, download, and format switching passed.');
} finally {
  await browser.close();
}
