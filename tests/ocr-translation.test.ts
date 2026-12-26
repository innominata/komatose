import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import {id,calls,cleanup,store} from './task-adapter-fixture';
const {translateOcrSource, translateOcrPage}=await import('../src/lib/server/ocrReview');
const {reviewSource}=await import('../src/lib/server/regionAi');
after(cleanup);
test('OCR English uses the selected translator package with language and glossary',async()=>{
 const out=await translateOcrSource('待って',new AbortController().signal,{engine:id,lang:'japanese',seriesGlossary:'Name'});
 assert.equal(out,'Test. 待って');
 const last=(await calls()).at(-1);
 assert.equal(last.task.id,'translate');
 assert.equal(last.input.lang,'japanese');
 assert.equal(last.input.seriesGlossary,'Name');
 assert.equal(last.attachments.length,0);
});
test('chapter OCR sends one indexed page with distinct readings and repeated dialogue', async () => {
  const before = (await calls()).length;
  const regions: import('../src/lib/ocrConsensus').OcrReading[][] = [
    [{ model: 'a', source: '待って' }, { model: 'b', source: '待って' }],
    [{ model: 'a', source: '誰ですか' }, { model: 'b', source: '誰だ' }],
    [{ model: 'a', source: '待って' }, { model: 'b', source: '失敗', error: 'failed' }],
  ];
  await translateOcrPage(regions, new AbortController().signal, { engine: id, lang: 'japanese' }, 'Page 2');
  const requests = (await calls()).slice(before);
  assert.equal(requests.length, 1);
  const { input } = requests[0];
  assert.equal(input.pageLabel, 'Page 2');
  assert.ok(!input.ocrSource);
  assert.deepEqual(input.boxes.map((box: { source: string }) => box.source), ['待って', '誰ですか', '誰だ', '待って']);
  assert.deepEqual(regions.flat().map(r => r.translation), [
    'Test. 待って', 'Test. 待って', 'Test. 誰ですか', 'Test. 誰だ', 'Test. 待って', undefined,
  ]);
});
test('reader without enquiry supplies source and selected translator supplies attributed English',async()=>{
 const result=await reviewSource({engine:id,model:''},Buffer.from('fixture'),undefined,'japanese',{engine:id});
 assert.equal(result.suggestions[0].text,'待って');
 assert.equal(result.suggestions[0].translation,'Test. 待って');
 assert.match(result.answer,/English supplied by/);
 assert.equal(store.findRegistryRow(id)!.probes?.advisory,undefined);
});
test('translator failure is reported separately without invalidating reader evidence',async()=>{
 store.saveProbeResult(id,{operation:'translate',ok:false,outcome:'unsupported',at:Date.now()});
 await assert.rejects(reviewSource({engine:id,model:''},Buffer.from('fixture'),undefined,'japanese',{engine:id}),/independent reading completed.*English translation could not run/);
 assert.equal(store.findRegistryRow(id)!.probes?.sourceReview?.ok,true);
});
