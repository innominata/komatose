import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directorUnresolvedNote } from '../src/lib/directorNotes';

const note = { runId: 'r', at: 1, source: '우적', body: '', message: 'Director could not apply the saved proofread.' };

test('the Director note shows while the region still has the text Director saw', () => {
  assert.equal(directorUnresolvedNote({ source: '우적', body: '', status: 'draft' } as any, { directorUnresolved: note }), note.message);
});

test('editing the source or English, or approving the region, settles the note', () => {
  assert.equal(directorUnresolvedNote({ source: '우적우적', body: '', status: 'draft' } as any, { directorUnresolved: note }), undefined);
  assert.equal(directorUnresolvedNote({ source: '우적', body: 'CHOMP', status: 'draft' } as any, { directorUnresolved: note }), undefined);
  assert.equal(directorUnresolvedNote({ source: '우적', body: '', status: 'approved' } as any, { directorUnresolved: note }), undefined);
  assert.equal(directorUnresolvedNote({ source: '우적', body: '', status: 'draft' } as any, {}), undefined);
});
