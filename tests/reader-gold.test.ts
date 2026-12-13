import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bagSimilarity, cleanProofreaderItem, goldCropKey, goldKey, sameGoldCrop, matchItemsToLines, parseProofreaderItems,
} from '../src/lib/readerGold';

// Made-up text in the shapes real proofreader replies take.
const REPLY = `Here’s this one:
1. 오늘은 바람이 많이 부네요. / 창문을 닫아 주세요...
Literal: “It is very windy today. / Please close the window...”
Localized: “It’s so windy today. Could you shut the window?”
2. 쿵 / 쿵 (SFX, twice)
Localized: “THUD / THUD”
3. (No text, leaves falling)
4. Sign: 작은 빵집
5. 우적 → “CRUNCH”
6. 너는 왜 항상 늦니? (Mom’s thought)
Notes:
1. Size in panel 2. The bubble is small.
2. 바람. It means wind, and the speaker is annoyed by it, so keep the tone light.`;

test('reply items keep the original text and drop notes, labels and English asides', () => {
  assert.deepEqual(parseProofreaderItems(REPLY), [
    '오늘은 바람이 많이 부네요. 창문을 닫아 주세요...',
    '쿵 쿵',
    '작은 빵집',
    '우적',
    '너는 왜 항상 늦니?',
  ]);
  assert.equal(cleanProofreaderItem('**괜찮아?**'), '괜찮아?');
  assert.equal(cleanProofreaderItem('응!! — “Yeah!!”'), '응!!');
  assert.equal(cleanProofreaderItem('Title logo: 숲 / 이야기'), '숲 이야기');
  assert.equal(cleanProofreaderItem('The “!” bubble'), '');
  assert.deepEqual(parseProofreaderItems(''), []);
});

test('comparable keys ignore spacing and punctuation and fold circled numbers', () => {
  assert.equal(goldKey('창문을 닫아… 주세요!!'), '창문을닫아주세요');
  assert.equal(goldKey('⑮세 이상'), '15세이상');
  assert.equal(bagSimilarity('가나다', '다나가'), 1);
  assert.equal(bagSimilarity('', '가'), 0);
});

test('items match their own regions, including scrambled OCR, and only close matches are trusted', () => {
  const items = parseProofreaderItems(REPLY);
  const matches = matchItemsToLines(items, [
    // Scrambled multi-line OCR with one wrong syllable: same characters, different order.
    { id: 'wind', source: '창문을 / 오늘은 바람이 많이 부네요 / 닫아 주세요' },
    // OCR that dropped a syllable: matched, but too short to trust.
    { id: 'thud', source: '쿵' },
    { id: 'bakery', source: '작은 빵집' },
    // The snapshot the proofreader saw is used too.
    { id: 'late', source: '', snapshotSource: '너는 왜 항상 늦니' },
    { id: 'empty', source: '' },
  ]);
  const byLine = new Map(matches.map((m) => [m.lineId, m]));
  assert.equal(byLine.get('wind')?.item, '오늘은 바람이 많이 부네요. 창문을 닫아 주세요...');
  assert.equal(byLine.get('wind')?.trusted, true);
  assert.equal(byLine.get('thud')?.item, '쿵 쿵');
  assert.equal(byLine.get('thud')?.trusted, false);
  assert.equal(byLine.get('bakery')?.trusted, true);
  assert.equal(byLine.get('late')?.trusted, true);
  assert.equal(byLine.has('empty'), false);
  // 우적 matched nothing: each item and each region is used at most once.
  assert.equal(matches.length, 4);
  assert.equal(new Set(matches.map((m) => m.item)).size, matches.length);
});

test('a weak character overlap is not a match', () => {
  assert.deepEqual(matchItemsToLines(['안녕하세요'], [{ id: 'a', source: '고마워요' }]), []);
});

test('crop keys change when the region moves or changes page', () => {
  const box = { x: 0.1, y: 0.2, w: 0.3, h: 0.05 };
  assert.equal(goldCropKey('p1', box), goldCropKey('p1', { ...box, x: 0.1004 }));
  assert.notEqual(goldCropKey('p1', box), goldCropKey('p1', { ...box, x: 0.12 }));
  assert.notEqual(goldCropKey('p1', box), goldCropKey('p2', box));
});

test('a check survives a refit but not a moved or re-cut region', () => {
  const box = { x: 0.1, y: 0.2, w: 0.3, h: 0.05 };
  const key = goldCropKey('p1', box);
  assert.ok(sameGoldCrop(key, 'p1', box));
  assert.ok(sameGoldCrop(key, 'p1', { x: 0.101, y: 0.201, w: 0.302, h: 0.05 }), 'a refit nudges the box');
  assert.ok(!sameGoldCrop(key, 'p1', { ...box, x: 0.16 }), 'moved by a fifth of its width');
  assert.ok(sameGoldCrop(key, 'p1', { x: 0.1, y: 0.194, w: 0.3, h: 0.064 }), 'padded above and below');
  assert.ok(!sameGoldCrop(key, 'p1', { ...box, h: 0.1 }), 'grown to take in another line');
  assert.ok(!sameGoldCrop(key, 'p1', { ...box, x: 0.2, w: 0.2 }), 'cut down to part of the text');
  assert.ok(!sameGoldCrop(key, 'p2', box));
  assert.ok(!sameGoldCrop('garbage', 'p1', box));
});
