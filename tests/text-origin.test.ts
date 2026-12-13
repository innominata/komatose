import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'komatose-text-origin-'));
process.env.SCAN_ROOT = root;
process.env.SCAN_DATA_DIR = join(root, 'data');
process.env.DATABASE_URL = join(root, 'data/test.db');

const { sqlite } = await import('../src/lib/server/db');
const { suggestionOrigin, originLabel, MANUAL_ORIGIN } = await import('../src/lib/textOrigin');
const { setTextOrigin } = await import('../src/lib/server/textOrigin');
const { acceptSuggestion } = await import('../src/lib/server/workflowService');
after(() => { sqlite.close(); rmSync(root, { recursive: true, force: true }); });

sqlite.prepare("INSERT INTO users(id, username, password_hash, role, created_at) VALUES('u','editor','x','admin',1)").run();
sqlite.prepare("INSERT INTO series(id,slug,title,created_at,updated_at) VALUES('s','series','Series',1,1)").run();
sqlite.prepare("INSERT INTO episodes(id,series_id,slug,title,created_at,updated_at) VALUES('e','s','chapter','1',1,1)").run();

function addLine(id: string, source = '', body = '') {
  sqlite.prepare(`INSERT INTO lines(id,episode_id,image_id,body,line_type,status,placed,sort_order,updated_at,source,source_state)
    VALUES(?, 'e', NULL, ?, '""', 'none', 1, 0, 1, ?, 'read')`).run(id, body, source);
}
const row = (id: string) => sqlite.prepare('SELECT source,body,source_by,body_by,revision FROM lines WHERE id=?').get(id) as
  { source: string; body: string; source_by: string; body_by: string; revision: number };

test('a suggestion reason names the models its text came from, and only those', () => {
  assert.deepEqual(suggestionOrigin('source-review', 'Hayai OCR v2.5 Nova · silhouette · Hy-MT2 1.8B Manga v5', true),
    { source: 'Hayai OCR v2.5 Nova', body: 'Hy-MT2 1.8B Manga v5' });
  assert.deepEqual(suggestionOrigin('source-review', 'Hayai OCR v2.5 Nova · Strata', false), { source: 'Hayai OCR v2.5 Nova' });
  // A vision model that read and translated: one name for both.
  assert.deepEqual(suggestionOrigin('source-review', 'deepseek-flash', true), { source: 'deepseek-flash', body: 'deepseek-flash' });
  assert.deepEqual(suggestionOrigin('source-review', 'Review Transcription · PaddleOCR-VL-1.6', false), { source: 'PaddleOCR-VL-1.6' });
  // Agreeing readings merged into one card name every reader.
  assert.deepEqual(suggestionOrigin('source-review', 'PP-OCRv5 Korean · Strata\nreader-rabbit · Strata', true),
    { source: 'PP-OCRv5 Korean + reader-rabbit', body: 'Strata' });
  assert.deepEqual(suggestionOrigin('source-enquiry', 'Enquire · deepseek-flash: Corrects the OCR error: 쓰레기장', false), { source: 'deepseek-flash' });
  assert.deepEqual(suggestionOrigin('revise', 'Review Translation · Composer 2.5 (current): SFX for fumbling', false), { body: 'Composer 2.5' });
  assert.deepEqual(suggestionOrigin('proofread', "Proofreading model · deepseek-flash: Restored the glossary term 'rolling paper'", false), { body: 'deepseek-flash' });
  assert.deepEqual(suggestionOrigin('translation', 'Translated by Sugoi v4 Ja→En · Japanese → English.', false), { body: 'Sugoi v4 Ja→En' });
  // Reasons that name no model give no origin, rather than a guess.
  assert.deepEqual(suggestionOrigin('translation', 'Translation of: ゴミ\nSpeaker label, retained untranslated as supplied.', false), {});
  assert.deepEqual(suggestionOrigin('alternative', 'Literal reading.', false), {});
  assert.deepEqual(suggestionOrigin('source-review', 'Review Transcription · Strata\nThe second word is smudged in the scan.', false), { source: 'Strata' });
  assert.equal(originLabel(MANUAL_ORIGIN), 'Manual');
  assert.equal(originLabel('Strata'), 'Strata');
  assert.equal(originLabel(''), '');
});

test('text that changes without naming its origin loses the old label; dash cleanup and labels alone do not', () => {
  addLine('l1', '먹을', 'EAT');
  sqlite.prepare("UPDATE lines SET source=?,source_by=?,body=?,body_by=? WHERE id='l1'").run('먹을래', 'Strata', 'WANT SOME', 'Hy-MT2');
  assert.equal(row('l1').source_by, 'Strata');
  assert.equal(row('l1').body_by, 'Hy-MT2');
  const revision = row('l1').revision;
  // A writer that does not say where the text came from leaves no label rather than a wrong one.
  sqlite.prepare("UPDATE lines SET source='먹을래?' WHERE id='l1'").run();
  assert.equal(row('l1').source_by, '');
  assert.equal(row('l1').body_by, 'Hy-MT2', 'the English is untouched');
  // The storage boundary turns dashes into ASCII: that is the same English.
  sqlite.prepare("UPDATE lines SET body=?,body_by='Strata' WHERE id='l1'").run('WAIT — WHAT');
  assert.equal(row('l1').body, 'WAIT - WHAT');
  assert.equal(row('l1').body_by, 'Strata');
  // Writing a label alone neither bumps the line's revision nor touches its text.
  const before = row('l1').revision;
  setTextOrigin('l1', { source: 'reader-rabbit' });
  assert.equal(row('l1').source_by, 'reader-rabbit');
  assert.equal(row('l1').revision, before);
  assert.ok(before > revision);
});

test('typed text is Manual, a reformat keeps its origin, and an accepted suggestion names its model', async () => {
  const { PATCH } = await import('../src/routes/api/episodes/[eid]/lines/[lid]/+server');
  addLine('l2', '혼내주러 왔다', 'CAME TO SCOLD');
  setTextOrigin('l2', { source: 'reader-rabbit', body: 'Strata' });
  const patch = async (fields: Record<string, unknown>) => {
    const response = await PATCH({
      locals: { user: { id: 'u', username: 'editor', role: 'admin' } },
      params: { eid: 'e', lid: 'l2' },
      request: new Request('http://local/lines/l2', { method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...fields, expectedRevision: row('l2').revision }) }),
    } as any);
    assert.equal(response.status, 200);
    return (await response.json()).line;
  };
  // Sentence case keeps the words: the English keeps the translator's name.
  let line = await patch({ body: 'Came to scold', bodyBy: 'Strata' });
  assert.equal(line.bodyBy, 'Strata');
  assert.equal(line.sourceBy, 'reader-rabbit');
  line = await patch({ body: 'I came to give you a scolding!' });
  assert.equal(line.bodyBy, MANUAL_ORIGIN);
  line = await patch({ source: '혼내주러 왔다!' });
  assert.equal(line.sourceBy, MANUAL_ORIGIN);
  // An unchanged field keeps its label.
  line = await patch({ source: '혼내주러 왔다!', status: 'needs_work' });
  assert.equal(line.sourceBy, MANUAL_ORIGIN);
  assert.equal(line.bodyBy, MANUAL_ORIGIN);

  sqlite.prepare(`INSERT INTO suggestions(id,episode_id,line_id,base_revision,body,reason,kind,state,created_at,translation)
    VALUES('sg','e','l2',?,'혼내주러 왔다!!','Hayai OCR v2.5 Nova · silhouette · Hy-MT2 1.8B Manga v5','source-review','pending',1,'I CAME TO SCOLD YOU!!')`)
    .run(row('l2').revision);
  acceptSuggestion('e', 'sg', 'u', 'accept');
  assert.equal(row('l2').source, '혼내주러 왔다!!');
  assert.equal(row('l2').source_by, 'Hayai OCR v2.5 Nova');
  assert.equal(row('l2').body_by, 'Hy-MT2 1.8B Manga v5');
});
