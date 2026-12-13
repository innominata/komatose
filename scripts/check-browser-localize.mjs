/** Isolated Localize Raw workflow, persistent chat and compaction. */
import { chromium, expect } from '@playwright/test';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
const base = process.env.SCAN_TEST_BASEURL;
let executablePath = process.env.SCAN_TEST_CHROMIUM || chromium.executablePath();
if (!existsSync(executablePath) && !process.env.SCAN_TEST_CHROMIUM) {
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), '.cache/ms-playwright');
  if (existsSync(cache)) executablePath = readdirSync(cache).filter(n => /^chromium-\d+$/.test(n))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map(n => join(cache, n, 'chrome-linux64/chrome')).find(existsSync) || executablePath;
}
const browser = await chromium.launch({ executablePath, headless: true });
const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
await context.addCookies([{ name: 'scan_session', value: 'fixture-local-session', domain: '127.0.0.1', path: '/' }]);
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(e.message));
const api = `${base}/api/episodes/fixture-episode`;
try {
  await page.goto(`${base}/series/fixture-series/episodes/fixture-episode`);
  await page.getByRole('navigation', { name: 'Chapter workflow' }).waitFor();
  await expect(async () => {
    await page.locator('[data-find="settings"]').click();
    await expect(page.locator('[data-find="settings-drawer"]')).toBeVisible();
  }).toPass({ timeout: 30000 });
  await page.locator('[data-find="set-localize"]').click();
  const picker = page.getByLabel('Localize Raw model');
  await expect(picker.locator('option', { hasText: 'Localization fixture' })).toHaveCount(1);
  await picker.selectOption({ label: 'Localization fixture · Local' });
  await expect(picker).toBeEnabled();
  const summaryPicker = page.getByLabel('Localize Raw compaction model');
  await expect(picker.locator('option', { hasText: 'Summary fixture' })).toHaveCount(0);
  await summaryPicker.selectOption({ label: 'Summary fixture · Local' });
  await expect(summaryPicker).toBeEnabled();
  const summaryModelId = await summaryPicker.inputValue();
  const localizationModelId = await picker.inputValue();
  await page.getByRole('button', { name: 'Create proofreader chat' }).click();
  const chatLink = page.getByRole('link', { name: 'Open proofreader chat' });
  await expect(chatLink).toBeVisible();
  const firstUrl = await chatLink.getAttribute('href');
  const observer = await context.newPage();
  observer.on('pageerror', e => errors.push(e.message));
  await observer.goto(`${base}${firstUrl}`);
  await expect(observer.locator('textarea').last()).toBeEnabled();

  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  const translate = page.getByRole('navigation', { name: 'Chapter workflow' }).getByRole('button', { name: 'Translate', exact: true });
  await expect(async () => { await translate.click(); await expect(translate).toHaveClass(/active/); }).toPass({ timeout: 30000 });
  await page.getByRole('complementary', { name: 'Pages in chapter order' }).getByRole('button', { name: 'Open page 1', exact: true }).click();
  console.log('Checking single-page localization');
  await page.locator('[data-find="localize-raw"]').click();
  await expect(observer.locator('.msg.assistant').last()).toContainText('Hang');
  await expect(observer.locator('.msg.assistant').last()).not.toContainText('tight here.');
  const running = await (await context.request.get(`${api}/workflow`)).json();
  expect(running.jobs.find(j => j.payload?.method === 'localize').state).toBe('running');

  await expect(page.getByRole('dialog', { name: 'Localize Raw', exact: true })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Localize Raw', exact: true })).toContainText('Hang tight here.');
  let state = await (await context.request.get(`${api}/workflow`)).json();
  const job = state.jobs.find(j => j.payload?.method === 'localize');
  expect(job.state).toBe('completed');
  await expect(observer.locator('.msg.assistant')).toHaveCount(1);
  await expect(observer.locator('.msg.assistant').last()).toContainText('Hang tight here.');
  expect(job.payload.mode).toBe('raw');
  expect(job.progress.snapshot.typeset).toBeUndefined();
  await page.getByRole('button', { name: 'Close proofreader', exact: true }).click();
  await page.locator('[data-find="localize-raw"]').click();
  await expect(page.getByRole('dialog', { name: 'Saved Localize Raw proofreader reply' })).toContainText('Hang tight here.');
  state = await (await context.request.get(`${api}/workflow`)).json();
  expect(state.jobs.filter(j => j.payload?.method === 'localize')).toHaveLength(1);
  await page.getByRole('button', { name: 'Close saved reply', exact: true }).click();
  await page.locator('[data-find="view-menu"]').click();
  await expect(page.getByRole('menuitem', { name: 'Chat', exact: true })).toBeVisible();
  await page.locator('[data-find="proofreader-chat"]').click();
  await expect(page).toHaveURL(`${base}${firstUrl}`);
  await expect(page.locator('.msg').filter({ hasText: 'Hang tight here.' })).toHaveCount(1);
  console.log('Checking editor chat context');
  // A real editor turn uses the same session, not a separate context field.
  const composer = page.locator('textarea').last();
  await composer.fill('Keep Mina casual.');
  await composer.press('Enter');
  await expect(observer.locator('.msg.user').filter({ hasText: 'Keep Mina casual.' })).toHaveCount(1);
  await expect(observer.locator('.msg.assistant')).toHaveCount(2);
  await expect(observer.locator('.msg.assistant').last()).toContainText('Hang');
  await expect(observer.locator('.msg.assistant').last()).not.toContainText('tight here.');
  await expect(page.locator('.msg').filter({ hasText: 'Keep Mina casual.' })).toHaveCount(1);
  await expect(page.locator('button[title="Stop"]')).toHaveCount(0);
  await page.goto(`${base}/series/fixture-series/episodes/fixture-episode`);
  await expect(async () => {
    await page.locator('[data-find="settings"]').click();
    await expect(page.locator('[data-find="settings-drawer"]')).toBeVisible();
  }).toPass({ timeout: 30000 });
  await page.locator('[data-find="set-localize"]').click();
  await expect(page.getByLabel('Localize Raw compaction model')).toHaveValue(summaryModelId);
  await expect(page.locator('[data-find="compact-localize"]')).toBeEnabled();
  console.log('Checking compaction');
  await page.locator('[data-find="compact-localize"]').click();
  await expect(page.getByRole('status')).toContainText('previous session remains');
  const nextUrl = await page.getByRole('link', { name: 'Open proofreader chat' }).getAttribute('href');
  expect(nextUrl).not.toBe(firstUrl);
  const history = await (await context.request.get(`${base}/api/chat/conversations`)).json();
  expect(history.conversations.filter(c => c.title === 'The Lantern Keeper - Proofreader')).toHaveLength(2);
  await page.goto(`${base}${nextUrl}`);
  await expect(page.getByText(/Continue the series localization using this handoff/)).toBeVisible();
  await expect(page.getByText(/Handoff: Keep Mina casual/)).toBeVisible();
  await expect(page.getByText(/Summarized by summary-browser-fixture/)).toBeVisible();
  const nextChat = await (await context.request.get(`${base}/api/chat/conversations/${nextUrl.split('conversation=')[1]}`)).json();
  expect(nextChat.conversation.modelId).toBe(localizationModelId);
  await page.goto(`${base}/series/fixture-series/episodes/fixture-episode`);
  await page.getByRole('navigation', { name: 'Chapter workflow' }).waitFor();
  const translateChapter = page.getByRole('navigation', { name: 'Chapter workflow' }).getByRole('button', { name: 'Translate', exact: true });
  await expect(async () => { await translateChapter.click(); await expect(translateChapter).toHaveClass(/active/); }).toPass({ timeout: 30000 });
  await page.getByRole('group', { name: 'Run on' }).getByRole('button', { name: 'Whole chapter', exact: true }).click();
  console.log('Checking chapter localization');
  await page.getByRole('button', { name: 'Localize All Raw', exact: true }).click({ timeout: 10000 });
  await expect(async () => {
    const chapterState = await (await context.request.get(`${api}/workflow`)).json();
    const batch = chapterState.jobs.find(j => j.kind === 'page-proofread-batch' && j.payload?.method === 'localize');
    expect(batch?.state).toBe('completed');
    expect(batch.payload.imageIds).not.toContain(job.payload.imageId);
    expect(batch.progress.completed).toBe(batch.progress.total);
    for (const imageId of batch.payload.imageIds) expect(chapterState.jobs.some(j => j.kind === 'page-proofread' && j.payload?.method === 'localize' && j.payload.imageId === imageId && j.state === 'completed')).toBe(true);
  }).toPass({ timeout: 60000 });
  expect(errors).toEqual([]);
  console.log('Localize Raw browser passed: chapter localization, saved reply reuse, live streaming, editor context and compaction history.');
} finally { await browser.close(); }
