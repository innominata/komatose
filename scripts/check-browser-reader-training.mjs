import { existsSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { chromium, expect } from '@playwright/test';

/**
 * Series → Font readers: the training plan lists the fixture chapter, a line without gold
 * can be checked by hand, a finished run shows its scores and the lines it still misreads,
 * and a trained reader on disk is listed and can be renamed. Training itself needs a GPU
 * and the Nova weights, so this check records a finished run instead of starting one.
 */
const base = process.env.SCAN_TEST_BASEURL;
const dataDir = process.env.SCAN_TEST_DATA;
if (!base || !dataDir) throw new Error('Run through scripts/test-browser.mjs for an isolated fixture');
let executablePath = process.env.SCAN_TEST_CHROMIUM || chromium.executablePath();
if (!existsSync(executablePath)) {
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || join(homedir(), '.cache/ms-playwright');
  executablePath = readdirSync(cache).filter(n => /^chromium-\d+$/.test(n))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map(n => join(cache, n, 'chrome-linux64/chrome')).find(existsSync) || executablePath;
}
const shots = '/tmp/scan-acceptance';
mkdirSync(shots, { recursive: true });

// A trained reader folder, as the trainer leaves it (weights are placeholders here).
const reader = join(dataDir, 'models/review/reader-fixture-0001');
mkdirSync(reader, { recursive: true });
for (const file of ['model.safetensors', 'config.json', 'modeling_hayai.py', 'configuration_hayai.py', 'tokenizer.json']) writeFileSync(join(reader, file), 'x');
writeFileSync(join(reader, 'komatose-reader.json'), JSON.stringify({
  version: 1, arch: 'nova', label: 'Fixture reader', series: 'fixture-series', createdAt: Date.now(), port: 18120, languages: ['japanese'],
  metrics: { test: { base: { cer: 0.05, exact: 0.5, lines: 3 }, tuned: { cer: 0.01, exact: 0.9, lines: 3 } } },
}));

const db = new Database(join(dataDir, 'scan.db'));
const now = Date.now();
db.prepare(`INSERT INTO reader_trainings (id, series_id, state, options, progress, log, report, reader_id, created_at, updated_at)
  VALUES ('run-done', 'fixture-series', 'completed', ?, '{"stage":"done","message":"Finished"}', '["12:00:00 Training finished"]', ?, 'reader-fixture-0001', ?, ?)`)
  .run(JSON.stringify({ fontIds: [], testChapters: [], valChapters: [], liveChapters: [], synthetic: 1000, epochs: 1, masked: true, label: '' }),
    JSON.stringify({
      minutes: 12.5,
      test: { base: { cer: 0.05, exact: 0.5, lines: 3 }, tuned: { cer: 0.01, exact: 0.9, lines: 3 },
        raw: { base: { cer: 0.06, exact: 0.4, lines: 2 }, tuned: { cer: 0.02, exact: 0.8, lines: 2 } } },
      lines: [
        { id: 'fixture-line-0-0', split: 'test', chapter: 'Chapter 1', gold: 'ここで待って。', base: 'ここで待て', tuned: 'ここで待てっ' },
        { id: 'fixture-line-0-1', split: 'test', chapter: 'Chapter 1', gold: '本当に行くの？', base: '本当に行くの', tuned: '本当に行くの？' },
      ],
      screened: [{ id: 'fixture-line-0-2', chapter: 'Chapter 1', label: '本当に行くの？', read: '夜明けまでに戻る', matches: '夜明けまでに戻る。' }],
    }), now, now);
db.close();

const browser = await chromium.launch({ executablePath, headless: true });
const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
await context.addCookies([{ name: 'scan_session', value: 'fixture-local-session', domain: '127.0.0.1', path: '/' }]);
const page = await context.newPage();
const errors = [];
page.on('pageerror', e => errors.push(e.message));
try {
  await page.goto(`${base}/series/fixture-series`);
  await page.locator('[data-find="font-readers-link"]').click();
  await expect(page.getByRole('heading', { name: 'Font readers' })).toBeVisible();

  // The plan: the fixture chapter, with no gold yet, so training cannot start.
  const start = page.locator('[data-find="reader-training-start"]');
  await expect(start).toContainText('Chapter 1');
  await expect(start.getByRole('button', { name: 'Start training' })).toBeDisabled();

  // A finished run: scores, the held-back label, and the line still misread with its crop.
  const run = page.locator('[data-find="reader-run"]').first();
  await expect(run).toContainText('12.5 min');
  await expect(run.getByRole('row', { name: /Test chapters/ })).toContainText('5.0% · 50%');
  await expect(run.getByRole('row', { name: /Test chapters/ })).toContainText('1.0% · 90%');
  await run.getByText('1 labels held back').click();
  await expect(run).toContainText('the label of “夜明けまでに戻る。”');
  await run.getByText('1 held-out lines the trained reader still misreads').click();
  await expect(run).toContainText('Trained: ここで待てっ');
  const crop = run.locator('.miss img').first();
  await expect.poll(() => crop.evaluate(i => i.complete && i.naturalWidth > 0)).toBe(true);

  // The trained reader on disk is listed with its scores, and can be renamed.
  const list = page.locator('[data-find="reader-list"]');
  await expect(list).toContainText('Fixture reader');
  await expect(list).toContainText('held-out CER 5.0% → 1.0%');
  page.once('dialog', dialog => dialog.accept('Fixture reader v2'));
  await list.getByRole('button', { name: 'Rename' }).click();
  await expect(list).toContainText('Fixture reader v2');

  // Gold review: check one line by hand; it counts as checked and leaves the review list.
  const gold = page.locator('[data-find="reader-gold"]');
  await gold.getByRole('button', { name: 'Review lines without gold' }).click();
  const first = gold.locator('.gold-row').first();
  await expect(first).toContainText('Saved: ここで待って。');
  const before = await gold.locator('.gold-row').count();
  await first.getByRole('button', { name: 'Saved is right' }).click();
  await expect(gold.locator('.gold-row')).toHaveCount(before - 1);
  await expect(gold.getByRole('row', { name: /Chapter 1/ }).locator('td').nth(1)).toHaveText('1');
  await page.screenshot({ path: `${shots}/font-readers.png`, fullPage: true });

  expect(errors).toEqual([]);
  console.log('Font readers: ok');
} finally {
  await browser.close();
}
