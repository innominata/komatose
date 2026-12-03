import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ImageRow, LineRow } from '../src/lib/types';
import type { RegionData } from '../src/lib/workflow';
import { DEFAULT_STYLE } from '../src/lib/workflow';
import { transformRegion } from '../src/lib/server/pageGeometry';
import { layoutKey } from '../src/lib/server/typesetting';
import { prepareActionConfirmation } from '../src/lib/prepareActions';

const page = { id: 'p', width: 690, height: 2464, dpi: 72, originalName: 'p.png', role: 'page' } as ImageRow;
const line = { id: 'l', x: 0.2, y: 0.1, w: 0.1, h: 0.02 } as LineRow;
const region = (dpi: number) => ({
  polygon: [{ x: 0.2, y: 0.1 }, { x: 0.3, y: 0.12 }],
  layout: {
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="690" height="2464" viewBox="0 0 690 2464"><text>CHOMP</text></svg>',
    width: 690, height: 2464, dpi, size: 18, key: '', style: DEFAULT_STYLE,
    rows: [{ x: 140, baseline: 260, width: 60, text: 'CHOMP' }],
  },
}) as unknown as RegionData;

test('an upscale keeps regions in place and lettering at the same point size on the page', () => {
  const t = { sx: 4, sy: 4, dx: 0, dy: 0, width: 2760, height: 9856 };
  const { bounds, region: next } = transformRegion(line, region(72), page, t, 4);
  next.polygon!.forEach((p, i) => {
    const was = region(72).polygon![i];
    assert.ok(Math.abs(p.x - was.x) < 1e-9 && Math.abs(p.y - was.y) < 1e-9);
  });
  for (const [k, v] of Object.entries({ x: 0.2, y: 0.1, w: 0.1, h: 0.02 })) assert.ok(Math.abs(bounds[k as keyof typeof bounds] - v) < 1e-9);
  assert.equal(next.layout!.dpi, 288);
  assert.equal(next.layout!.rows[0].x, 560);
  // Keyed at the scaled DPI, so the page's scaled DPI finds it current and does not refit it.
  assert.equal(next.layout!.key, layoutKey({ ...line, ...bounds }, next, { ...page, width: 2760, height: 9856 }, DEFAULT_STYLE, 288));
});

test('a plain resize leaves lettering DPI alone', () => {
  const { region: next } = transformRegion(line, region(72), page, { sx: 2, sy: 2, dx: 0, dy: 0, width: 1380, height: 4928 });
  assert.equal(next.layout!.dpi, 72);
});

test('upscale confirmations say whether the page size changes', () => {
  const images = [{ id: 'a', originalName: 'a.png', role: 'page' }] as ImageRow[];
  assert.match(prepareActionConfirmation({ op: 'upscale', scale: 4 }, images)!, /×4/);
  assert.match(prepareActionConfirmation({ op: 'upscale', scale: 1 }, images)!, /current size/);
});
