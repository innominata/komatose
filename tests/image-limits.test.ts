import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { fitMessageImages, fitModelImage, MAX_MODEL_IMAGE_SIDE } from '../src/lib/server/imageLimits';

const page = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#fff' } }).png().toBuffer();

test('a webtoon page taller than vision APIs accept is scaled to fit, keeping its shape', async () => {
  const tall = await page(800, 16000);
  const fitted = await sharp(await fitModelImage(tall)).metadata();
  assert.equal(fitted.height, MAX_MODEL_IMAGE_SIDE);
  assert.equal(fitted.width, 400);
  assert.equal(fitted.format, 'png');
  const small = await page(800, 1200);
  assert.equal(await fitModelImage(small), small, 'pages within the limit are sent as they are');
});

test('only oversized inline images in a request are replaced', async () => {
  const tall = (await page(600, 9000)).toString('base64');
  const small = (await page(100, 100)).toString('base64');
  const messages = [
    { role: 'system', content: 'Find text' },
    { role: 'user', content: [
      { type: 'text', text: 'Page' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${tall}` } },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${small}` } },
    ] },
  ];
  const out = await fitMessageImages(messages);
  const parts = out[1].content as any[];
  const first = await sharp(Buffer.from(parts[1].image_url.url.split(',')[1], 'base64')).metadata();
  assert.equal(first.height, MAX_MODEL_IMAGE_SIDE);
  assert.equal(parts[2].image_url.url, `data:image/png;base64,${small}`);
  assert.equal(out[0], messages[0]);
  const untouched = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${small}` } }] }];
  assert.equal(await fitMessageImages(untouched), untouched);
});
