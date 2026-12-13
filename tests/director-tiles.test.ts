import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
process.env.SCAN_ROOT = await mkdtemp(join(tmpdir(), 'komatose-tiles-'));
process.env.SCAN_DATA_DIR = join(process.env.SCAN_ROOT, 'data');
process.env.DATABASE_URL = join(process.env.SCAN_DATA_DIR, 'test.db');
const { putDoc } = await import('../src/lib/server/workflowStore');
const { coverageTiles, pageUpscale, toTile, fromTile, insideTile, TILE_MAX_ASPECT } = await import('../src/lib/server/directorTiles');

/** A tall strip: grey panels with white gutters between them, and a blank stretch. */
async function strip(width: number, panels: [number, number][], height: number) {
  return sharp({ create: { width, height, channels: 3, background: '#fff' } })
    .composite(panels.map(([top, bottom]) => ({
      input: { create: { width: width - 40, height: bottom - top, channels: 3 as const, background: '#888' } },
      left: 20, top,
    })))
    .png().toBuffer();
}

test('a tall page is cut into strips in its gutters, at its size before upscaling', async () => {
  // Upscaled ×2: 800 px wide, so strips are 400 px wide and at most 800 tall.
  const panels: [number, number][] = [[100, 700], [800, 1500], [1600, 2300], [2400, 3000], [3100, 3700]];
  const raw = await strip(800, panels, 6000);
  const tiles = await coverageTiles(raw, 2);
  assert.ok(tiles.length >= 3, `${tiles.length} strips`);
  for (const tile of tiles) {
    const meta = await sharp(tile.image).metadata();
    assert.equal(meta.width, 400, 'the upscale is undone');
    assert.ok(meta.height! <= 400 * TILE_MAX_ASPECT * 1.25, `strip ${meta.height} px tall`);
    // Every panel is wholly inside a strip or wholly outside it: cuts fall in gutters.
    for (const [top, bottom] of panels) {
      const box: [number, number, number, number] = [0, top / 6000, 1, (bottom - top) / 6000];
      assert.ok(insideTile(box, tile) || !toTile(box, tile), `panel ${top}-${bottom} is cut`);
    }
  }
  // The blank end of the page is not sent.
  assert.ok(tiles.every((tile) => tile.top < 3800 / 6000), 'blank strips are left out');
  // Every panel is in some strip.
  for (const [top, bottom] of panels)
    assert.ok(tiles.some((tile) => insideTile([0, top / 6000, 1, (bottom - top) / 6000], tile)));
});

test('artwork with no gutter is cut into overlapping strips', async () => {
  const raw = await strip(400, [[0, 3000]], 3000);
  const tiles = await coverageTiles(raw, 1);
  assert.ok(tiles.length >= 3);
  for (let i = 1; i < tiles.length; i++)
    assert.ok(tiles[i].top < tiles[i - 1].top + tiles[i - 1].height, 'neighbouring strips overlap');
  assert.ok(Math.abs(tiles.at(-1)!.top + tiles.at(-1)!.height - 1) < 1e-9, 'the strips reach the bottom');
});

test('a page short enough is sent whole', async () => {
  const raw = await strip(1000, [[50, 1300]], 1400);
  const tiles = await coverageTiles(raw, 1);
  assert.deepEqual(tiles.map((t) => [t.top, t.height]), [[0, 1]]);
});

test('boxes move between strip and page fractions', () => {
  const tile = { top: 0.5, height: 0.25 };
  const local = toTile([0.1, 0.55, 0.2, 0.05], tile)!;
  [0.1, 0.2, 0.2, 0.2].forEach((v, i) => assert.ok(Math.abs(local[i] - v) < 1e-9));
  assert.equal(toTile([0.1, 0.1, 0.2, 0.05], tile), undefined);
  const back = fromTile({ x: 0.1, y: 0.2, w: 0.2, h: 0.2 }, tile);
  assert.ok(Math.abs(back.y - 0.55) < 1e-9 && Math.abs(back.h - 0.05) < 1e-9);
});

test('a page records how many times it was upscaled', () => {
  putDoc(null, 'page:upscaled', { upscaled: 2 }, 0);
  assert.equal(pageUpscale('upscaled'), 2);
  putDoc(null, 'page:native', {}, 0);
  assert.equal(pageUpscale('native'), 1);
});
